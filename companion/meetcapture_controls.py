"""
MeetCapture Native Floating Controls Companion (Python Win32 Fallback Host).

Used automatically when Windows Smart App Control / Application Control blocks execution
of the standalone unsigned C# binary (companion/meetcapture-controls.exe).
Runs under signed pythonw.exe via Chrome Native Messaging (stdin/stdout length-prefixed JSON),
owns a WS_EX_TOPMOST draggable window with SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE).
"""

import ctypes
from ctypes import wintypes
import json
import struct
import sys
import threading
import time

user32 = ctypes.WinDLL("user32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
gdi32 = ctypes.WinDLL("gdi32", use_last_error=True)

WDA_EXCLUDEFROMCAPTURE = 0x00000011

WS_POPUP = 0x80000000
WS_VISIBLE = 0x10000000
WS_CHILD = 0x40000000
WS_EX_TOPMOST = 0x00000008
WS_EX_TOOLWINDOW = 0x00000080

BS_OWNERDRAW = 0x0000000B
BS_PUSHBUTTON = 0x00000000

WM_DESTROY = 0x0002
WM_PAINT = 0x000F
WM_CLOSE = 0x0010
WM_SETFONT = 0x0030
WM_DRAWITEM = 0x002B
WM_LBUTTONDOWN = 0x0201
WM_TIMER = 0x0113
WM_COMMAND = 0x0111
WM_APP_MSG = 0x8001
WM_APP_CLOSE = 0x8002
WM_NCLBUTTONDOWN = 0x00A1
HTCAPTION = 0x02

ID_BTN_PAUSE = 101
ID_BTN_RESUME = 102
ID_BTN_STOP = 103
TIMER_UI_ID = 1
TIMER_AUTOCLOSE_ID = 2

SW_SHOW = 5
SW_HIDE = 0
DT_CENTER = 0x00000001
DT_VCENTER = 0x00000004
DT_SINGLELINE = 0x00000020
DT_LEFT = 0x00000000
TRANSPARENT = 1

# BGR colors for Win32 GDI
COL_BG = 0x00181311          # #111318
COL_BG2 = 0x00271F1B         # #1B1F27
COL_BORDER = 0x00463832
COL_ACCENT = 0x00FF6877      # #7768FF
COL_SUCCESS = 0x0097C920     # #20C997
COL_SUCCESS_BG = 0x00242A14
COL_DANGER = 0x005A4DFF      # #FF4D5A
COL_DANGER_BG = 0x001C1630
COL_WARN = 0x000B9EF5        # #F59E0B
COL_WARN_BG = 0x0012242E
COL_TEXT = 0x00FFFFFF
COL_MUTED = 0x00B8A9A1

WNDPROCTYPE = ctypes.WINFUNCTYPE(ctypes.c_ssize_t, wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)


class WNDCLASS(ctypes.Structure):
    _fields_ = [
        ("style", wintypes.UINT),
        ("lpfnWndProc", WNDPROCTYPE),
        ("cbClsExtra", ctypes.c_int),
        ("cbWndExtra", ctypes.c_int),
        ("hInstance", wintypes.HINSTANCE),
        ("hIcon", wintypes.HANDLE),
        ("hCursor", wintypes.HANDLE),
        ("hbrBackground", wintypes.HBRUSH),
        ("lpszMenuName", wintypes.LPCWSTR),
        ("lpszClassName", wintypes.LPCWSTR),
    ]


class PAINTSTRUCT(ctypes.Structure):
    _fields_ = [
        ("hdc", wintypes.HDC),
        ("fErase", wintypes.BOOL),
        ("rcPaint", wintypes.RECT),
        ("fRestore", wintypes.BOOL),
        ("fIncUpdate", wintypes.BOOL),
        ("rgbReserved", ctypes.c_byte * 32),
    ]


class DRAWITEMSTRUCT(ctypes.Structure):
    _fields_ = [
        ("CtlType", wintypes.UINT),
        ("CtlID", wintypes.UINT),
        ("itemID", wintypes.UINT),
        ("itemAction", wintypes.UINT),
        ("itemState", wintypes.UINT),
        ("hwndItem", wintypes.HWND),
        ("hDC", wintypes.HDC),
        ("rcItem", wintypes.RECT),
        ("itemData", ctypes.c_size_t),
    ]


user32.DefWindowProcW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
user32.DefWindowProcW.restype = ctypes.c_ssize_t
user32.RegisterClassW.argtypes = [ctypes.POINTER(WNDCLASS)]
user32.RegisterClassW.restype = wintypes.ATOM
user32.CreateWindowExW.argtypes = [
    wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD,
    ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
    wintypes.HWND, wintypes.HMENU, wintypes.HINSTANCE, wintypes.LPVOID,
]
user32.CreateWindowExW.restype = wintypes.HWND
user32.DestroyWindow.argtypes = [wintypes.HWND]
user32.DestroyWindow.restype = wintypes.BOOL
user32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
user32.ShowWindow.restype = wintypes.BOOL
user32.EnableWindow.argtypes = [wintypes.HWND, wintypes.BOOL]
user32.EnableWindow.restype = wintypes.BOOL
user32.InvalidateRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT), wintypes.BOOL]
user32.InvalidateRect.restype = wintypes.BOOL
user32.BeginPaint.argtypes = [wintypes.HWND, ctypes.POINTER(PAINTSTRUCT)]
user32.BeginPaint.restype = wintypes.HDC
user32.EndPaint.argtypes = [wintypes.HWND, ctypes.POINTER(PAINTSTRUCT)]
user32.EndPaint.restype = wintypes.BOOL
user32.FillRect.argtypes = [wintypes.HDC, ctypes.POINTER(wintypes.RECT), wintypes.HBRUSH]
user32.FillRect.restype = ctypes.c_int
user32.SetWindowRgn.argtypes = [wintypes.HWND, wintypes.HRGN, wintypes.BOOL]
user32.SetWindowRgn.restype = ctypes.c_int
user32.SetTimer.argtypes = [wintypes.HWND, ctypes.c_size_t, wintypes.UINT, ctypes.c_void_p]
user32.SetTimer.restype = ctypes.c_size_t
user32.KillTimer.argtypes = [wintypes.HWND, ctypes.c_size_t]
user32.KillTimer.restype = wintypes.BOOL
user32.LoadCursorW.argtypes = [wintypes.HINSTANCE, ctypes.c_void_p]
user32.LoadCursorW.restype = wintypes.HCURSOR
user32.SystemParametersInfoW.argtypes = [wintypes.UINT, wintypes.UINT, ctypes.c_void_p, wintypes.UINT]
user32.SystemParametersInfoW.restype = wintypes.BOOL
user32.SendMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
user32.SendMessageW.restype = ctypes.c_ssize_t
user32.SetWindowDisplayAffinity.argtypes = [wintypes.HWND, wintypes.DWORD]
user32.SetWindowDisplayAffinity.restype = wintypes.BOOL
user32.GetWindowDisplayAffinity.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
user32.GetWindowDisplayAffinity.restype = wintypes.BOOL
user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
user32.PostMessageW.restype = wintypes.BOOL
user32.DrawTextW.argtypes = [wintypes.HDC, wintypes.LPCWSTR, ctypes.c_int, ctypes.POINTER(wintypes.RECT), wintypes.UINT]
user32.DrawTextW.restype = ctypes.c_int
kernel32.GetModuleHandleW.argtypes = [wintypes.LPCWSTR]
kernel32.GetModuleHandleW.restype = wintypes.HINSTANCE
gdi32.CreateSolidBrush.argtypes = [wintypes.COLORREF]
gdi32.CreateSolidBrush.restype = wintypes.HBRUSH
gdi32.CreatePen.argtypes = [ctypes.c_int, ctypes.c_int, wintypes.COLORREF]
gdi32.CreatePen.restype = wintypes.HPEN
gdi32.CreateFontW.argtypes = [
    ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
    wintypes.DWORD, wintypes.DWORD, wintypes.DWORD, wintypes.DWORD,
    wintypes.DWORD, wintypes.DWORD, wintypes.DWORD, wintypes.DWORD, wintypes.LPCWSTR,
]
gdi32.CreateFontW.restype = wintypes.HFONT
gdi32.SelectObject.argtypes = [wintypes.HDC, wintypes.HGDIOBJ]
gdi32.SelectObject.restype = wintypes.HGDIOBJ
gdi32.DeleteObject.argtypes = [wintypes.HGDIOBJ]
gdi32.DeleteObject.restype = wintypes.BOOL
gdi32.GetStockObject.argtypes = [ctypes.c_int]
gdi32.GetStockObject.restype = wintypes.HGDIOBJ
gdi32.CreateRoundRectRgn.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int]
gdi32.CreateRoundRectRgn.restype = wintypes.HRGN
gdi32.SetBkMode.argtypes = [wintypes.HDC, ctypes.c_int]
gdi32.SetBkMode.restype = ctypes.c_int
gdi32.SetTextColor.argtypes = [wintypes.HDC, wintypes.COLORREF]
gdi32.SetTextColor.restype = wintypes.COLORREF
gdi32.Rectangle.argtypes = [wintypes.HDC, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int]
gdi32.Rectangle.restype = wintypes.BOOL


class NativeControlsApp:
    def __init__(self):
        self.hwnd = None
        self.btn_pause = None
        self.btn_resume = None
        self.btn_stop = None
        self.write_lock = threading.Lock()
        self.incoming_queue = []
        self.queue_lock = threading.Lock()
        self.closing = False

        self.status = "recording"
        self.source_text = "Entire Screen"
        self.elapsed_base_ms = 0
        self.synced_at_ms = int(time.monotonic() * 1000)
        self.size_bytes = 0
        self.has_mic = False
        self.has_sys = False
        self.error_text = ""
        self.blink_on = True
        self.blink_ticks = 0
        self.excluded = False
        self.affinity_err = 0

        self.font_bold = gdi32.CreateFontW(-12, 0, 0, 0, 700, 0, 0, 0, 1, 0, 0, 5, 0, "Segoe UI")
        self.font_sub = gdi32.CreateFontW(-11, 0, 0, 0, 400, 0, 0, 0, 1, 0, 0, 5, 0, "Segoe UI")
        self.font_timer = gdi32.CreateFontW(-20, 0, 0, 0, 700, 0, 0, 0, 1, 0, 0, 5, 0, "Consolas")
        self.font_btn = gdi32.CreateFontW(-13, 0, 0, 0, 700, 0, 0, 0, 1, 0, 0, 5, 0, "Segoe UI")
        self._wndproc_ref = WNDPROCTYPE(self._wnd_proc)

    def send_json(self, obj):
        try:
            data = json.dumps(obj).encode("utf-8")
            header = struct.pack("<I", len(data))
            with self.write_lock:
                sys.stdout.buffer.write(header + data)
                sys.stdout.buffer.flush()
        except Exception:
            pass

    def _format_duration(self):
        if self.status not in ("recording", "paused"):
            return "00:00:00"
        ms = self.elapsed_base_ms
        if self.status == "recording":
            ms += max(0, int(time.monotonic() * 1000) - self.synced_at_ms)
        secs = max(0, int(ms // 1000))
        h = secs // 3600
        m = (secs % 3600) // 60
        s = secs % 60
        return f"{h:02d}:{m:02d}:{s:02d}"

    def _format_bytes(self, b):
        if b < 1024:
            return f"{b} B"
        if b < 1024 * 1024:
            return f"{b / 1024.0:.1f} KB"
        return f"{b / (1024.0 * 1024.0):.2f} MB"

    def _update_buttons(self):
        if not self.btn_pause:
            return
        if self.status == "recording":
            user32.ShowWindow(self.btn_pause, SW_SHOW)
            user32.EnableWindow(self.btn_pause, True)
            user32.ShowWindow(self.btn_resume, SW_HIDE)
            user32.ShowWindow(self.btn_stop, SW_SHOW)
            user32.EnableWindow(self.btn_stop, True)
        elif self.status == "paused":
            user32.ShowWindow(self.btn_pause, SW_HIDE)
            user32.ShowWindow(self.btn_resume, SW_SHOW)
            user32.EnableWindow(self.btn_resume, True)
            user32.ShowWindow(self.btn_stop, SW_SHOW)
            user32.EnableWindow(self.btn_stop, True)
        elif self.status == "processing":
            user32.EnableWindow(self.btn_pause, False)
            user32.EnableWindow(self.btn_resume, False)
            user32.EnableWindow(self.btn_stop, False)
        else:
            user32.ShowWindow(self.btn_pause, SW_HIDE)
            user32.ShowWindow(self.btn_resume, SW_HIDE)
            user32.ShowWindow(self.btn_stop, SW_HIDE)

    def _apply_state(self, st):
        if not isinstance(st, dict):
            return
        if st.get("status"):
            self.status = str(st["status"])
        if st.get("elapsedMs") is not None:
            self.elapsed_base_ms = int(st["elapsedMs"])
            self.synced_at_ms = int(time.monotonic() * 1000)
        if st.get("sizeBytes") is not None:
            self.size_bytes = int(st["sizeBytes"])
        if st.get("hasMicAudio") is not None:
            self.has_mic = bool(st["hasMicAudio"])
        if st.get("hasSystemAudio") is not None:
            self.has_sys = bool(st["hasSystemAudio"])
        self.source_text = "Entire Screen \u2022 Meet" if st.get("isGoogleMeet") else "Entire Screen"
        if st.get("error"):
            self.error_text = str(st["error"])

        if self.status == "saved":
            self.elapsed_base_ms = 0
            user32.SetTimer(self.hwnd, TIMER_AUTOCLOSE_ID, 1600, None)
        elif self.status == "error":
            self.elapsed_base_ms = 0
            user32.SetTimer(self.hwnd, TIMER_AUTOCLOSE_ID, 2500, None)
        elif self.status in ("recording", "paused"):
            user32.KillTimer(self.hwnd, TIMER_AUTOCLOSE_ID)
        elif self.status == "ready":
            self.elapsed_base_ms = 0

        self._update_buttons()
        user32.InvalidateRect(self.hwnd, None, True)

    def _drain_messages(self):
        with self.queue_lock:
            items = list(self.incoming_queue)
            self.incoming_queue.clear()
        for msg in items:
            mtype = msg.get("type")
            if mtype == "close":
                self.closing = True
                user32.DestroyWindow(self.hwnd)
                return
            if mtype in ("state", "init") and isinstance(msg.get("state"), dict):
                self._apply_state(msg["state"])

    def _reader_loop(self):
        try:
            while not self.closing:
                len_bytes = sys.stdin.buffer.read(4)
                if not len_bytes or len(len_bytes) < 4:
                    break
                length = struct.unpack("<I", len_bytes)[0]
                if length <= 0 or length > 1024 * 1024:
                    break
                raw = sys.stdin.buffer.read(length)
                if not raw or len(raw) < length:
                    break
                msg = json.loads(raw.decode("utf-8"))
                with self.queue_lock:
                    self.incoming_queue.append(msg)
                if self.hwnd:
                    user32.PostMessageW(self.hwnd, WM_APP_MSG, 0, 0)
        except Exception:
            pass
        if not self.closing and self.hwnd:
            self.closing = True
            user32.PostMessageW(self.hwnd, WM_APP_CLOSE, 0, 0)

    def _fill_rect(self, hdc, left, top, right, bottom, color_bgr):
        rc = wintypes.RECT(left, top, right, bottom)
        br = gdi32.CreateSolidBrush(color_bgr)
        user32.FillRect(hdc, ctypes.byref(rc), br)
        gdi32.DeleteObject(br)

    def _draw_text(self, hdc, text, left, top, right, bottom, color_bgr, font, flags):
        rc = wintypes.RECT(left, top, right, bottom)
        gdi32.SetBkMode(hdc, TRANSPARENT)
        gdi32.SetTextColor(hdc, color_bgr)
        old = gdi32.SelectObject(hdc, font)
        user32.DrawTextW(hdc, text, -1, ctypes.byref(rc), flags)
        gdi32.SelectObject(hdc, old)

    def _on_paint(self, hwnd):
        ps = PAINTSTRUCT()
        hdc = user32.BeginPaint(hwnd, ctypes.byref(ps))
        try:
            self._fill_rect(hdc, 0, 0, 356, 152, COL_BG)
            # Outer subtle border
            pen = gdi32.CreatePen(0, 1, COL_BORDER)
            old_pen = gdi32.SelectObject(hdc, pen)
            null_br = gdi32.GetStockObject(5)  # NULL_BRUSH
            old_br = gdi32.SelectObject(hdc, null_br)
            gdi32.Rectangle(hdc, 0, 0, 355, 151)
            gdi32.SelectObject(hdc, old_br)
            gdi32.SelectObject(hdc, old_pen)
            gdi32.DeleteObject(pen)

            # Status pill
            if self.status == "paused":
                p_bg, p_fg, p_txt = COL_WARN_BG, COL_WARN, "PAUSED"
                show_dot = True
            elif self.status == "processing":
                p_bg, p_fg, p_txt = COL_BG2, COL_ACCENT, "SAVING"
                show_dot = True
            elif self.status == "saved":
                p_bg, p_fg, p_txt = COL_SUCCESS_BG, COL_SUCCESS, "SAVED"
                show_dot = True
            elif self.status == "error":
                p_bg, p_fg, p_txt = COL_DANGER_BG, COL_DANGER, "ERROR"
                show_dot = True
            else:
                p_bg, p_fg, p_txt = COL_DANGER_BG, COL_DANGER, "REC"
                show_dot = self.blink_on

            self._fill_rect(hdc, 14, 14, 92, 40, p_bg)
            if show_dot:
                self._fill_rect(hdc, 22, 23, 30, 31, p_fg)
            self._draw_text(hdc, p_txt, 34, 14, 90, 40, p_fg, self.font_bold, DT_LEFT | DT_VCENTER | DT_SINGLELINE)

            # Source chip
            self._fill_rect(hdc, 98, 14, 224, 40, COL_BG2)
            self._draw_text(hdc, self.source_text, 100, 14, 222, 40, COL_MUTED, self.font_bold, DT_CENTER | DT_VCENTER | DT_SINGLELINE)

            # Timer
            self._draw_text(hdc, self._format_duration(), 228, 12, 342, 42, COL_TEXT, self.font_timer, 0x00000002 | DT_VCENTER | DT_SINGLELINE)

            # Subtitle
            if self.status == "saved":
                sub = "Saved to MeetCapture Library"
            else:
                excl_txt = "Hidden from capture" if self.excluded else "Exclusion unavailable"
                audio_parts = []
                if self.has_sys:
                    audio_parts.append("Sys")
                if self.has_mic:
                    audio_parts.append("Mic")
                a_str = "+".join(audio_parts) if audio_parts else "Video"
                sub = f"{excl_txt} \u2022 {a_str} \u2022 {self._format_bytes(self.size_bytes)}"
            self._draw_text(hdc, sub, 14, 52, 342, 74, COL_MUTED, self.font_sub, DT_LEFT | DT_VCENTER | DT_SINGLELINE)

            # Done / error banner when controls hidden
            if self.status == "saved":
                self._fill_rect(hdc, 14, 92, 342, 134, COL_SUCCESS_BG)
                self._draw_text(hdc, "Recording saved locally", 14, 92, 342, 134, COL_SUCCESS, self.font_btn, DT_CENTER | DT_VCENTER | DT_SINGLELINE)
            elif self.status == "error":
                self._fill_rect(hdc, 14, 92, 342, 134, COL_DANGER_BG)
                self._draw_text(hdc, self.error_text or "Recording error", 14, 92, 342, 134, COL_DANGER, self.font_btn, DT_CENTER | DT_VCENTER | DT_SINGLELINE)
        finally:
            user32.EndPaint(hwnd, ctypes.byref(ps))

    def _on_draw_item(self, lp):
        dis = DRAWITEMSTRUCT.from_address(lp)
        rc = dis.rcItem
        if dis.CtlID == ID_BTN_PAUSE:
            bg, fg, txt = COL_BG2, COL_TEXT, "Pause"
        elif dis.CtlID == ID_BTN_RESUME:
            bg, fg, txt = COL_ACCENT, COL_TEXT, "Resume"
        else:
            bg, fg, txt = COL_DANGER, COL_TEXT, "Stop Recording"

        self._fill_rect(dis.hDC, rc.left, rc.top, rc.right, rc.bottom, bg)
        if dis.CtlID == ID_BTN_PAUSE:
            pen = gdi32.CreatePen(0, 1, COL_BORDER)
            op = gdi32.SelectObject(dis.hDC, pen)
            ob = gdi32.SelectObject(dis.hDC, gdi32.GetStockObject(5))
            gdi32.Rectangle(dis.hDC, rc.left, rc.top, rc.right - 1, rc.bottom - 1)
            gdi32.SelectObject(dis.hDC, ob)
            gdi32.SelectObject(dis.hDC, op)
            gdi32.DeleteObject(pen)
        self._draw_text(dis.hDC, txt, rc.left, rc.top, rc.right, rc.bottom, fg, self.font_btn, DT_CENTER | DT_VCENTER | DT_SINGLELINE)
        return 1

    def _wnd_proc(self, hwnd, msg, wp, lp):
        if msg == WM_PAINT:
            self._on_paint(hwnd)
            return 0
        if msg == WM_DRAWITEM:
            return self._on_draw_item(lp)
        if msg == WM_LBUTTONDOWN:
            user32.ReleaseCapture()
            user32.SendMessageW(hwnd, WM_NCLBUTTONDOWN, HTCAPTION, 0)
            return 0
        if msg == WM_COMMAND:
            cid = wp & 0xFFFF
            if cid == ID_BTN_PAUSE:
                user32.EnableWindow(self.btn_pause, False)
                self.send_json({"type": "action", "action": "pause"})
                return 0
            if cid == ID_BTN_RESUME:
                user32.EnableWindow(self.btn_resume, False)
                self.send_json({"type": "action", "action": "resume"})
                return 0
            if cid == ID_BTN_STOP:
                user32.EnableWindow(self.btn_stop, False)
                self.send_json({"type": "action", "action": "stop"})
                return 0
        if msg == WM_TIMER:
            if wp == TIMER_UI_ID:
                if self.status == "recording":
                    self.blink_ticks += 1
                    if self.blink_ticks % 2 == 0:
                        self.blink_on = not self.blink_on
                else:
                    self.blink_on = True
                user32.InvalidateRect(hwnd, None, False)
                return 0
            if wp == TIMER_AUTOCLOSE_ID:
                user32.KillTimer(hwnd, TIMER_AUTOCLOSE_ID)
                self.closing = True
                user32.DestroyWindow(hwnd)
                return 0
        if msg == WM_APP_MSG:
            self._drain_messages()
            return 0
        if msg == WM_APP_CLOSE or msg == WM_CLOSE:
            if not self.closing:
                self.send_json({"type": "closed"})
            self.closing = True
            user32.DestroyWindow(hwnd)
            return 0
        if msg == WM_DESTROY:
            user32.KillTimer(hwnd, TIMER_UI_ID)
            user32.KillTimer(hwnd, TIMER_AUTOCLOSE_ID)
            user32.PostQuitMessage(0)
            return 0
        return user32.DefWindowProcW(hwnd, msg, wp, lp)

    def run(self):
        try:
            user32.SetProcessDPIAware()
        except Exception:
            pass

        hinst = kernel32.GetModuleHandleW(None)
        wc = WNDCLASS(
            0,
            self._wndproc_ref,
            0,
            0,
            hinst,
            None,
            user32.LoadCursorW(None, ctypes.c_void_p(32512)),
            gdi32.CreateSolidBrush(COL_BG),
            None,
            "MeetCaptureNativeControlsClass",
        )
        user32.RegisterClassW(ctypes.byref(wc))

        wa = wintypes.RECT()
        user32.SystemParametersInfoW(0x0030, 0, ctypes.byref(wa), 0)  # SPI_GETWORKAREA
        w, h = 356, 152
        x = max(16, wa.right - w - 24)
        y = max(16, wa.bottom - h - 24)

        self.hwnd = user32.CreateWindowExW(
            WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
            "MeetCaptureNativeControlsClass",
            "MeetCapture Native Controls",
            WS_POPUP,
            x,
            y,
            w,
            h,
            None,
            None,
            hinst,
            None,
        )

        # Apply rounded region matching theme
        hrgn = gdi32.CreateRoundRectRgn(0, 0, w + 1, h + 1, 14, 14)
        user32.SetWindowRgn(self.hwnd, hrgn, True)

        # Create real accessible Win32 buttons
        self.btn_pause = user32.CreateWindowExW(
            0, "BUTTON", "Pause", WS_CHILD | WS_VISIBLE | BS_OWNERDRAW | BS_PUSHBUTTON,
            14, 92, 132, 40, self.hwnd, ctypes.c_void_p(ID_BTN_PAUSE), hinst, None
        )
        self.btn_resume = user32.CreateWindowExW(
            0, "BUTTON", "Resume", WS_CHILD | BS_OWNERDRAW | BS_PUSHBUTTON,
            14, 92, 132, 40, self.hwnd, ctypes.c_void_p(ID_BTN_RESUME), hinst, None
        )
        self.btn_stop = user32.CreateWindowExW(
            0, "BUTTON", "Stop Recording", WS_CHILD | WS_VISIBLE | BS_OWNERDRAW | BS_PUSHBUTTON,
            156, 92, 186, 40, self.hwnd, ctypes.c_void_p(ID_BTN_STOP), hinst, None
        )

        # Set capture exclusion strictly inside the owning process BEFORE showing the window
        set_ok = user32.SetWindowDisplayAffinity(self.hwnd, WDA_EXCLUDEFROMCAPTURE)
        err = ctypes.get_last_error()
        actual = wintypes.DWORD(0)
        get_ok = user32.GetWindowDisplayAffinity(self.hwnd, ctypes.byref(actual))
        self.excluded = bool(set_ok and get_ok and actual.value == WDA_EXCLUDEFROMCAPTURE)
        self.affinity_err = 0 if self.excluded else (err if err else -1)

        user32.ShowWindow(self.hwnd, SW_SHOW)

        self.send_json({
            "type": "ready",
            "excludedFromCapture": self.excluded,
            "affinityError": self.affinity_err,
            "hwnd": int(self.hwnd),
        })

        t = threading.Thread(target=self._reader_loop, daemon=True)
        t.start()

        user32.SetTimer(self.hwnd, TIMER_UI_ID, 250, None)
        msg = wintypes.MSG()
        while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
            user32.TranslateMessage(ctypes.byref(msg))
            user32.DispatchMessageW(ctypes.byref(msg))


if __name__ == "__main__":
    NativeControlsApp().run()
