using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace MeetCaptureCompanion
{
    internal static class NativeMethods
    {
        public const uint WDA_EXCLUDEFROMCAPTURE = 0x00000011;
        public const int WM_NCLBUTTONDOWN = 0x00A1;
        public const int HTCAPTION = 0x02;

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool SetWindowDisplayAffinity(IntPtr hWnd, uint dwAffinity);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool GetWindowDisplayAffinity(IntPtr hWnd, out uint dwAffinity);

        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        public static extern bool ReleaseCapture();

        [DllImport("user32.dll")]
        public static extern IntPtr SendMessage(IntPtr hWnd, int msg, int wParam, int lParam);

        [DllImport("gdi32.dll")]
        public static extern IntPtr CreateRoundRectRgn(int nLeftRect, int nTopRect, int nRightRect, int nBottomRect, int nWidthEllipse, int nHeightEllipse);

        [DllImport("gdi32.dll")]
        public static extern bool DeleteObject(IntPtr hObject);
    }

    internal sealed class FloatingControlsForm : Form
    {
        private readonly Stream _stdin;
        private readonly Stream _stdout;
        private readonly object _writeLock = new object();
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer();

        private readonly Color _bgPrimary = Color.FromArgb(17, 19, 24);      // #111318
        private readonly Color _bgSecondary = Color.FromArgb(27, 31, 39);    // #1B1F27
        private readonly Color _borderColor = Color.FromArgb(50, 56, 70);
        private readonly Color _accent = Color.FromArgb(119, 104, 255);      // #7768FF
        private readonly Color _success = Color.FromArgb(32, 201, 151);      // #20C997
        private readonly Color _danger = Color.FromArgb(255, 77, 90);        // #FF4D5A
        private readonly Color _warning = Color.FromArgb(245, 158, 11);      // #F59E0B
        private readonly Color _textPrimary = Color.White;
        private readonly Color _textMuted = Color.FromArgb(161, 169, 184);

        private Panel _pillPanel;
        private Panel _dotPanel;
        private Label _pillLabel;
        private Label _sourceLabel;
        private Label _timerLabel;
        private Label _subLabel;
        private Button _pauseButton;
        private Button _resumeButton;
        private Button _stopButton;
        private Label _doneLabel;

        private System.Windows.Forms.Timer _uiTimer;
        private System.Windows.Forms.Timer _autoCloseTimer;
        private Thread _readerThread;

        private string _status = "recording";
        private string _sourceText = "Entire Screen";
        private long _elapsedBaseMs = 0;
        private long _syncedAtTickMs = Environment.TickCount;
        private long _sizeBytes = 0;
        private bool _hasMicAudio = false;
        private bool _hasSystemAudio = false;
        private bool _blinkState = true;
        private int _blinkTicks = 0;
        private bool _excludedFromCapture = false;
        private int _affinityError = 0;
        private volatile bool _closing = false;

        public FloatingControlsForm()
        {
            _stdin = Console.OpenStandardInput();
            _stdout = Console.OpenStandardOutput();

            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            TopMost = true;
            ShowInTaskbar = false;
            BackColor = _bgPrimary;
            ForeColor = _textPrimary;
            Size = new Size(356, 152);
            DoubleBuffered = true;
            Text = "MeetCapture Native Controls";

            Rectangle workArea = Screen.PrimaryScreen != null
                ? Screen.PrimaryScreen.WorkingArea
                : new Rectangle(0, 0, 1280, 800);
            Location = new Point(
                Math.Max(16, workArea.Right - Width - 24),
                Math.Max(16, workArea.Bottom - Height - 24)
            );

            BuildUi();
            ApplyRoundedRegion();
        }

        private void BuildUi()
        {
            _pillPanel = new Panel();
            _pillPanel.Size = new Size(78, 26);
            _pillPanel.Location = new Point(14, 14);
            _pillPanel.BackColor = Color.FromArgb(48, 22, 28);
            AttachDrag(_pillPanel);

            _dotPanel = new Panel();
            _dotPanel.Size = new Size(8, 8);
            _dotPanel.Location = new Point(10, 9);
            _dotPanel.BackColor = _danger;
            GraphicsPath dotPath = new GraphicsPath();
            dotPath.AddEllipse(0, 0, 8, 8);
            _dotPanel.Region = new Region(dotPath);
            AttachDrag(_dotPanel);

            _pillLabel = new Label();
            _pillLabel.Text = "REC";
            _pillLabel.Font = new Font("Segoe UI", 8.5F, FontStyle.Bold);
            _pillLabel.ForeColor = _danger;
            _pillLabel.AutoSize = false;
            _pillLabel.Size = new Size(52, 20);
            _pillLabel.Location = new Point(22, 4);
            _pillLabel.TextAlign = ContentAlignment.MiddleLeft;
            AttachDrag(_pillLabel);

            _pillPanel.Controls.Add(_dotPanel);
            _pillPanel.Controls.Add(_pillLabel);

            _sourceLabel = new Label();
            _sourceLabel.Text = "Entire Screen";
            _sourceLabel.Font = new Font("Segoe UI", 8.5F, FontStyle.Bold);
            _sourceLabel.ForeColor = _textMuted;
            _sourceLabel.BackColor = _bgSecondary;
            _sourceLabel.AutoSize = false;
            _sourceLabel.Size = new Size(124, 26);
            _sourceLabel.Location = new Point(98, 14);
            _sourceLabel.TextAlign = ContentAlignment.MiddleCenter;
            AttachDrag(_sourceLabel);

            _timerLabel = new Label();
            _timerLabel.Text = "00:00:00";
            _timerLabel.Font = new Font("Consolas", 14.5F, FontStyle.Bold);
            _timerLabel.ForeColor = _textPrimary;
            _timerLabel.AutoSize = false;
            _timerLabel.Size = new Size(116, 28);
            _timerLabel.Location = new Point(226, 13);
            _timerLabel.TextAlign = ContentAlignment.MiddleRight;
            AttachDrag(_timerLabel);

            _subLabel = new Label();
            _subLabel.Text = "Excluded from capture \u2022 Preparing...";
            _subLabel.Font = new Font("Segoe UI", 8.2F, FontStyle.Regular);
            _subLabel.ForeColor = _textMuted;
            _subLabel.AutoSize = false;
            _subLabel.Size = new Size(328, 22);
            _subLabel.Location = new Point(14, 52);
            _subLabel.TextAlign = ContentAlignment.MiddleLeft;
            AttachDrag(_subLabel);

            _pauseButton = CreateActionButton("Pause", _bgSecondary, _textPrimary, new Point(14, 92), new Size(132, 40));
            _pauseButton.Click += delegate
            {
                _pauseButton.Enabled = false;
                SendAction("pause");
            };

            _resumeButton = CreateActionButton("Resume", _accent, Color.White, new Point(14, 92), new Size(132, 40));
            _resumeButton.Visible = false;
            _resumeButton.Click += delegate
            {
                _resumeButton.Enabled = false;
                SendAction("resume");
            };

            _stopButton = CreateActionButton("Stop Recording", _danger, Color.White, new Point(156, 92), new Size(186, 40));
            _stopButton.Click += delegate
            {
                _stopButton.Enabled = false;
                _pauseButton.Enabled = false;
                _resumeButton.Enabled = false;
                SendAction("stop");
            };

            _doneLabel = new Label();
            _doneLabel.Text = "Recording saved locally";
            _doneLabel.Font = new Font("Segoe UI", 10F, FontStyle.Bold);
            _doneLabel.ForeColor = _success;
            _doneLabel.BackColor = Color.FromArgb(20, 42, 36);
            _doneLabel.AutoSize = false;
            _doneLabel.Size = new Size(328, 40);
            _doneLabel.Location = new Point(14, 92);
            _doneLabel.TextAlign = ContentAlignment.MiddleCenter;
            _doneLabel.Visible = false;
            AttachDrag(_doneLabel);

            Controls.Add(_pillPanel);
            Controls.Add(_sourceLabel);
            Controls.Add(_timerLabel);
            Controls.Add(_subLabel);
            Controls.Add(_pauseButton);
            Controls.Add(_resumeButton);
            Controls.Add(_stopButton);
            Controls.Add(_doneLabel);

            AttachDrag(this);

            _uiTimer = new System.Windows.Forms.Timer();
            _uiTimer.Interval = 250;
            _uiTimer.Tick += OnUiTick;
            _uiTimer.Start();
        }

        private Button CreateActionButton(string text, Color back, Color fore, Point loc, Size sz)
        {
            Button btn = new Button();
            btn.Text = text;
            btn.FlatStyle = FlatStyle.Flat;
            btn.FlatAppearance.BorderSize = 1;
            btn.FlatAppearance.BorderColor = back == _bgSecondary ? _borderColor : back;
            btn.BackColor = back;
            btn.ForeColor = fore;
            btn.Font = new Font("Segoe UI", 9.5F, FontStyle.Bold);
            btn.Location = loc;
            btn.Size = sz;
            btn.Cursor = Cursors.Hand;
            btn.TabStop = false;
            return btn;
        }

        private void AttachDrag(Control ctrl)
        {
            ctrl.MouseDown += delegate(object sender, MouseEventArgs e)
            {
                if (e.Button == MouseButtons.Left)
                {
                    NativeMethods.ReleaseCapture();
                    NativeMethods.SendMessage(Handle, NativeMethods.WM_NCLBUTTONDOWN, NativeMethods.HTCAPTION, 0);
                }
            };
        }

        private void ApplyRoundedRegion()
        {
            IntPtr hrgn = NativeMethods.CreateRoundRectRgn(0, 0, Width + 1, Height + 1, 14, 14);
            try
            {
                Region = Region.FromHrgn(hrgn);
            }
            finally
            {
                NativeMethods.DeleteObject(hrgn);
            }
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            using (Pen pen = new Pen(_borderColor, 1.5F))
            {
                e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
                e.Graphics.DrawRectangle(pen, 1, 1, Width - 3, Height - 3);
            }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            ApplyCaptureExclusion();
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            ApplyCaptureExclusion();

            Dictionary<string, object> ready = new Dictionary<string, object>();
            ready["type"] = "ready";
            ready["excludedFromCapture"] = _excludedFromCapture;
            ready["affinityError"] = _affinityError;
            ready["hwnd"] = Handle.ToInt64();
            SendJson(ready);

            StartReaderThread();
        }

        private void ApplyCaptureExclusion()
        {
            bool setOk = NativeMethods.SetWindowDisplayAffinity(Handle, NativeMethods.WDA_EXCLUDEFROMCAPTURE);
            int err = Marshal.GetLastWin32Error();
            uint actualAffinity = 0;
            bool getOk = NativeMethods.GetWindowDisplayAffinity(Handle, out actualAffinity);

            _excludedFromCapture = setOk && getOk && (actualAffinity == NativeMethods.WDA_EXCLUDEFROMCAPTURE);
            _affinityError = _excludedFromCapture ? 0 : (err != 0 ? err : -1);
            UpdateSubtitle();
        }

        private void StartReaderThread()
        {
            if (_readerThread != null) return;
            _readerThread = new Thread(ReadLoop);
            _readerThread.IsBackground = true;
            _readerThread.Start();
        }

        private void ReadLoop()
        {
            byte[] lenBuf = new byte[4];
            try
            {
                while (!_closing)
                {
                    if (!ReadExact(_stdin, lenBuf, 4))
                    {
                        break;
                    }
                    int len = BitConverter.ToInt32(lenBuf, 0);
                    if (len <= 0 || len > 1024 * 1024)
                    {
                        break;
                    }
                    byte[] payloadBuf = new byte[len];
                    if (!ReadExact(_stdin, payloadBuf, len))
                    {
                        break;
                    }
                    string rawJson = Encoding.UTF8.GetString(payloadBuf);
                    Dictionary<string, object> msg = _json.Deserialize<Dictionary<string, object>>(rawJson);
                    if (msg != null && !IsDisposed)
                    {
                        BeginInvoke(new Action<Dictionary<string, object>>(HandleIncomingMessage), msg);
                    }
                }
            }
            catch
            {
                // Pipe disconnected
            }

            if (!_closing && !IsDisposed)
            {
                try
                {
                    BeginInvoke(new Action(delegate
                    {
                        _closing = true;
                        Close();
                    }));
                }
                catch
                {
                    // Ignore form disposal races
                }
            }
        }

        private static bool ReadExact(Stream s, byte[] buffer, int count)
        {
            int offset = 0;
            while (offset < count)
            {
                int read = s.Read(buffer, offset, count - offset);
                if (read <= 0) return false;
                offset += read;
            }
            return true;
        }

        private void HandleIncomingMessage(Dictionary<string, object> msg)
        {
            string msgType = msg.ContainsKey("type") && msg["type"] != null ? msg["type"].ToString() : "";
            if (msgType == "close")
            {
                _closing = true;
                Close();
                return;
            }

            if ((msgType == "state" || msgType == "init") && msg.ContainsKey("state"))
            {
                Dictionary<string, object> st = msg["state"] as Dictionary<string, object>;
                if (st != null)
                {
                    ApplyState(st);
                }
            }
        }

        private void ApplyState(Dictionary<string, object> st)
        {
            if (st.ContainsKey("status") && st["status"] != null)
            {
                _status = st["status"].ToString();
            }
            if (st.ContainsKey("elapsedMs") && st["elapsedMs"] != null)
            {
                _elapsedBaseMs = Convert.ToInt64(st["elapsedMs"]);
                _syncedAtTickMs = Environment.TickCount;
            }
            if (st.ContainsKey("sizeBytes") && st["sizeBytes"] != null)
            {
                _sizeBytes = Convert.ToInt64(st["sizeBytes"]);
            }
            if (st.ContainsKey("hasMicAudio") && st["hasMicAudio"] != null)
            {
                _hasMicAudio = Convert.ToBoolean(st["hasMicAudio"]);
            }
            if (st.ContainsKey("hasSystemAudio") && st["hasSystemAudio"] != null)
            {
                _hasSystemAudio = Convert.ToBoolean(st["hasSystemAudio"]);
            }
            bool isMeet = st.ContainsKey("isGoogleMeet") && st["isGoogleMeet"] != null && Convert.ToBoolean(st["isGoogleMeet"]);
            _sourceText = isMeet ? "Entire Screen \u2022 Meet" : "Entire Screen";
            _sourceLabel.Text = _sourceText;

            if (_status == "recording")
            {
                StopAutoClose();
                _pillPanel.BackColor = Color.FromArgb(48, 22, 28);
                _pillLabel.ForeColor = _danger;
                _pillLabel.Text = "REC";
                _dotPanel.BackColor = _danger;
                _dotPanel.Visible = true;

                _pauseButton.Visible = true;
                _pauseButton.Enabled = true;
                _resumeButton.Visible = false;
                _stopButton.Visible = true;
                _stopButton.Enabled = true;
                _doneLabel.Visible = false;
            }
            else if (_status == "paused")
            {
                StopAutoClose();
                _pillPanel.BackColor = Color.FromArgb(46, 36, 18);
                _pillLabel.ForeColor = _warning;
                _pillLabel.Text = "PAUSED";
                _dotPanel.BackColor = _warning;
                _dotPanel.Visible = true;

                _pauseButton.Visible = false;
                _resumeButton.Visible = true;
                _resumeButton.Enabled = true;
                _stopButton.Visible = true;
                _stopButton.Enabled = true;
                _doneLabel.Visible = false;
            }
            else if (_status == "processing")
            {
                _pillPanel.BackColor = Color.FromArgb(30, 28, 56);
                _pillLabel.ForeColor = _accent;
                _pillLabel.Text = "SAVING";
                _dotPanel.BackColor = _accent;
                _dotPanel.Visible = true;

                _pauseButton.Enabled = false;
                _resumeButton.Enabled = false;
                _stopButton.Enabled = false;
            }
            else if (_status == "saved")
            {
                _elapsedBaseMs = 0;
                _timerLabel.Text = "00:00:00";
                _pillPanel.BackColor = Color.FromArgb(18, 46, 38);
                _pillLabel.ForeColor = _success;
                _pillLabel.Text = "SAVED";
                _dotPanel.BackColor = _success;
                _dotPanel.Visible = true;

                _pauseButton.Visible = false;
                _resumeButton.Visible = false;
                _stopButton.Visible = false;
                _doneLabel.Text = "Recording saved locally";
                _doneLabel.ForeColor = _success;
                _doneLabel.Visible = true;

                ScheduleAutoClose(1600);
            }
            else if (_status == "error")
            {
                _elapsedBaseMs = 0;
                _timerLabel.Text = "00:00:00";
                _pillPanel.BackColor = Color.FromArgb(48, 22, 28);
                _pillLabel.ForeColor = _danger;
                _pillLabel.Text = "ERROR";
                _dotPanel.BackColor = _danger;
                _dotPanel.Visible = true;

                _pauseButton.Visible = false;
                _resumeButton.Visible = false;
                _stopButton.Visible = false;
                _doneLabel.Text = st.ContainsKey("error") && st["error"] != null ? st["error"].ToString() : "Recording error";
                _doneLabel.ForeColor = _danger;
                _doneLabel.Visible = true;

                ScheduleAutoClose(2500);
            }
            else if (_status == "ready")
            {
                _elapsedBaseMs = 0;
                _timerLabel.Text = "00:00:00";
            }

            UpdateSubtitle();
            RefreshTimerDisplay();
        }

        private void OnUiTick(object sender, EventArgs e)
        {
            if (_status == "recording")
            {
                _blinkTicks++;
                if (_blinkTicks % 2 == 0)
                {
                    _blinkState = !_blinkState;
                    _dotPanel.Visible = _blinkState;
                }
            }
            else
            {
                _dotPanel.Visible = true;
            }
            RefreshTimerDisplay();
        }

        private void RefreshTimerDisplay()
        {
            if (_status != "recording" && _status != "paused")
            {
                _timerLabel.Text = "00:00:00";
                return;
            }
            long ms = _elapsedBaseMs;
            if (_status == "recording")
            {
                long delta = unchecked((uint)Environment.TickCount - (uint)_syncedAtTickMs);
                ms += delta;
            }
            if (ms < 0) ms = 0;
            TimeSpan ts = TimeSpan.FromMilliseconds(ms);
            _timerLabel.Text = string.Format("{0:00}:{1:00}:{2:00}", (int)ts.TotalHours, ts.Minutes, ts.Seconds);
        }

        private void UpdateSubtitle()
        {
            string excl = _excludedFromCapture ? "Hidden from capture" : "Exclusion unavailable";
            if (_status == "saved")
            {
                _subLabel.Text = "Saved to MeetCapture Library";
                return;
            }
            List<string> audio = new List<string>();
            if (_hasSystemAudio) audio.Add("Sys");
            if (_hasMicAudio) audio.Add("Mic");
            string audioLabel = audio.Count > 0 ? string.Join("+", audio.ToArray()) : "Video";
            _subLabel.Text = string.Format("{0} \u2022 {1} \u2022 {2}", excl, audioLabel, FormatBytes(_sizeBytes));
        }

        private static string FormatBytes(long bytes)
        {
            if (bytes < 1024) return bytes + " B";
            if (bytes < 1024 * 1024) return (bytes / 1024.0).ToString("0.0") + " KB";
            return (bytes / (1024.0 * 1024.0)).ToString("0.00") + " MB";
        }

        private void ScheduleAutoClose(int delayMs)
        {
            StopAutoClose();
            _autoCloseTimer = new System.Windows.Forms.Timer();
            _autoCloseTimer.Interval = delayMs;
            _autoCloseTimer.Tick += delegate
            {
                StopAutoClose();
                _closing = true;
                Close();
            };
            _autoCloseTimer.Start();
        }

        private void StopAutoClose()
        {
            if (_autoCloseTimer != null)
            {
                _autoCloseTimer.Stop();
                _autoCloseTimer.Dispose();
                _autoCloseTimer = null;
            }
        }

        private void SendAction(string action)
        {
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "action";
            msg["action"] = action;
            SendJson(msg);
        }

        private void SendJson(object payload)
        {
            try
            {
                string raw = _json.Serialize(payload);
                byte[] bytes = Encoding.UTF8.GetBytes(raw);
                byte[] len = BitConverter.GetBytes(bytes.Length);
                lock (_writeLock)
                {
                    _stdout.Write(len, 0, 4);
                    _stdout.Write(bytes, 0, bytes.Length);
                    _stdout.Flush();
                }
            }
            catch
            {
                // Ignore broken stdout pipe
            }
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            if (!_closing)
            {
                Dictionary<string, object> closed = new Dictionary<string, object>();
                closed["type"] = "closed";
                SendJson(closed);
            }
            _closing = true;
            StopAutoClose();
            if (_uiTimer != null)
            {
                _uiTimer.Stop();
                _uiTimer.Dispose();
            }
            base.OnFormClosed(e);
        }
    }

    internal static class Program
    {
        [STAThread]
        private static int Main(string[] args)
        {
            if (args != null && args.Length > 0 && args[0] == "--check")
            {
                return 0;
            }
            try
            {
                NativeMethods.SetProcessDPIAware();
            }
            catch
            {
                // Ignore on older OS
            }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new FloatingControlsForm());
            return 0;
        }
    }
}
