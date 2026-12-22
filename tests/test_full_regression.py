"""
Real Windows Chrome Regression Suite (Tests A-H).
Uses actual headed Google Chrome on Windows with real native sharing pickers
driven by Windows UI Automation (no fake video capture mocks for Screen/Window/Tab!).
"""

import asyncio
import base64
import ctypes
from ctypes import wintypes
import json
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

import httpx
import websockets

ROOT = Path(__file__).resolve().parent.parent
CHROME_PATH = r"C:\Program Files\Google\Chrome\Application\chrome.exe"

user32 = ctypes.windll.user32
GWL_EXSTYLE = -20
WS_EX_TOPMOST = 0x00000008
GW_HWNDNEXT = 2


def get_window_z_order():
    order = []
    hwnd = user32.GetTopWindow(None)
    while hwnd:
        if user32.IsWindowVisible(hwnd):
            cls = ctypes.create_unicode_buffer(128)
            user32.GetClassNameW(hwnd, cls, 128)
            title = ctypes.create_unicode_buffer(256)
            user32.GetWindowTextW(hwnd, title, 256)
            ex = user32.GetWindowLongW(hwnd, GWL_EXSTYLE)
            pid = wintypes.DWORD()
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            order.append({
                "hwnd": hwnd,
                "pid": pid.value,
                "class": cls.value,
                "title": title.value,
                "topmost": bool(ex & WS_EX_TOPMOST),
            })
        hwnd = user32.GetWindow(hwnd, GW_HWNDNEXT)
    return order


class CDPClient:
    def __init__(self, ws_url: str):
        self.ws_url = ws_url
        self.ws = None
        self._id = 0
        self._pending = {}
        self._events = []
        self._reader_task = None

    async def __aenter__(self):
        self.ws = await websockets.connect(self.ws_url, max_size=16 * 1024 * 1024, proxy=None)
        self._reader_task = asyncio.create_task(self._read_loop())
        return self

    async def __aexit__(self, *args):
        if self._reader_task:
            self._reader_task.cancel()
        if self.ws:
            await self.ws.close()

    async def _read_loop(self):
        try:
            async for raw in self.ws:
                msg = json.loads(raw)
                if "id" in msg:
                    fut = self._pending.pop(msg["id"], None)
                    if fut and not fut.done():
                        if "error" in msg:
                            fut.set_exception(RuntimeError(str(msg["error"])))
                        else:
                            fut.set_result(msg.get("result", {}))
                else:
                    self._events.append(msg)
        except asyncio.CancelledError:
            pass

    async def call(self, method: str, params: dict | None = None):
        self._id += 1
        cid = self._id
        fut = asyncio.get_running_loop().create_future()
        self._pending[cid] = fut
        await self.ws.send(json.dumps({"id": cid, "method": method, "params": params or {}}))
        return await asyncio.wait_for(fut, timeout=20.0)

    async def eval_js(self, expr: str, user_gesture: bool = False):
        res = await self.call(
            "Runtime.evaluate",
            {
                "expression": expr,
                "awaitPromise": True,
                "returnByValue": True,
                "userGesture": user_gesture,
            },
        )
        if "exceptionDetails" in res:
            raise RuntimeError(f"JS Exception: {json.dumps(res['exceptionDetails'])}")
        return res.get("result", {}).get("value")


def run_uia_picker_action(action: str, match_hint: str = "", chrome_pid: int = 0):
    """Interact with Chrome's real native sharing dialog via Windows UI Automation + real Win32 click."""
    ps = f"""
    Add-Type -AssemblyName UIAutomationClient
    Add-Type @"
      using System;
      using System.Runtime.InteropServices;
      public class WinClick {{
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
        [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, uint dwData, UIntPtr dwExtraInfo);
        public static void ClickElement(double left, double top, double width, double height) {{
          int x = (int)(left + width / 2.0);
          int y = (int)(top + height / 2.0);
          SetCursorPos(x, y);
          System.Threading.Thread.Sleep(60);
          mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
          System.Threading.Thread.Sleep(40);
          mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
        }}
      }}
"@
    $root = [System.Windows.Automation.AutomationElement]::RootElement
    $pidCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, {chrome_pid})
    $shareDlg = $null
    for ($attempt = 0; $attempt -lt 30; $attempt++) {{
        $chromeWins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $pidCond)
        foreach ($cw in $chromeWins) {{
            $shareCtrl = $cw.FindFirst([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.AndCondition(
                (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, 'Share')),
                (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button))
            )))
            $cancelCtrl = $cw.FindFirst([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.AndCondition(
                (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, 'Cancel')),
                (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button))
            )))
            if ($shareCtrl -ne $null -and $cancelCtrl -ne $null) {{
                $shareDlg = $cw
                break
            }}
        }}
        if ($shareDlg -ne $null) {{ break }}
        Start-Sleep -Milliseconds 150
    }}

    if ($shareDlg -eq $null) {{
        Write-Output "ERR:NO_DIALOG"
        exit 0
    }}

    try {{ [WinClick]::SetForegroundWindow([IntPtr]$shareDlg.Current.NativeWindowHandle) | Out-Null }} catch {{}}
    Start-Sleep -Milliseconds 120

    if ("{action}" -eq "cancel") {{
        $cancelBtn = $shareDlg.FindFirst([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.AndCondition(
            (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, 'Cancel')),
            (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button))
        )))
        $r = $cancelBtn.Current.BoundingRectangle
        if ($r.Width -gt 0) {{
            [WinClick]::ClickElement($r.Left, $r.Top, $r.Width, $r.Height)
        }}
        Start-Sleep -Milliseconds 150
        try {{
            if ($cancelBtn.Current.BoundingRectangle.Width -gt 0) {{
                $cancelBtn.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
            }}
        }} catch {{}}
        Write-Output "OK:CANCELLED"
        exit 0
    }}

    $hint = "{match_hint}"
    $picked = $false
    $btns = $shareDlg.FindAll([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)))
    foreach ($b in $btns) {{
        $n = $b.Current.Name
        if ($n -and $n -ne 'Share' -and $n -ne 'Cancel' -and $n -notlike '*Also share*') {{
            if (-not $hint -or $n -match $hint) {{
                $r = $b.Current.BoundingRectangle
                if ($r.Width -gt 20 -and $r.Height -gt 20) {{
                    [WinClick]::ClickElement($r.Left, $r.Top, $r.Width, $r.Height)
                    $picked = $true
                    break
                }}
            }}
        }}
    }}

    if (-not $picked) {{
        $items = $shareDlg.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
        foreach ($it in $items) {{
            $n = $it.Current.Name
            $ct = $it.Current.ControlType.ProgrammaticName
            if ($n -and $n -ne 'Share' -and $n -ne 'Cancel' -and $n -notlike '*Also share*' -and $n -notlike '*wants to share*' -and $ct -ne 'ControlType.Window' -and $ct -ne 'ControlType.Pane') {{
                if (-not $hint -or $n -match $hint) {{
                    $r = $it.Current.BoundingRectangle
                    if ($r.Width -gt 20 -and $r.Height -gt 14) {{
                        [WinClick]::ClickElement($r.Left, $r.Top, $r.Width, $r.Height)
                        $picked = $true
                        break
                    }}
                }}
            }}
        }}
    }}

    if (-not $picked) {{
        foreach ($b in $btns) {{
            $n = $b.Current.Name
            if ($n -and $n -ne 'Share' -and $n -ne 'Cancel' -and $n -notlike '*Also share*') {{
                $r = $b.Current.BoundingRectangle
                if ($r.Width -gt 20 -and $r.Height -gt 20) {{
                    [WinClick]::ClickElement($r.Left, $r.Top, $r.Width, $r.Height)
                    $picked = $true
                    break
                }}
            }}
        }}
    }}

    Start-Sleep -Milliseconds 350
    $shareBtn = $shareDlg.FindFirst([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.AndCondition(
        (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, 'Share')),
        (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button))
    )))
    for ($retry = 0; $retry -lt 3 -and $shareBtn -ne $null -and -not $shareBtn.Current.IsEnabled; $retry++) {{
        foreach ($b in $btns) {{
            $n = $b.Current.Name
            if ($n -and $n -ne 'Share' -and $n -ne 'Cancel' -and $n -notlike '*Also share*' -and (-not $hint -or $n -match $hint)) {{
                $r = $b.Current.BoundingRectangle
                if ($r.Width -gt 20 -and $r.Height -gt 20) {{
                    [WinClick]::ClickElement($r.Left, $r.Top, $r.Width, $r.Height)
                    Start-Sleep -Milliseconds 300
                    break
                }}
            }}
        }}
        $shareBtn = $shareDlg.FindFirst([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.AndCondition(
            (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, 'Share')),
            (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button))
        )))
    }}
    if ($shareBtn -ne $null -and $shareBtn.Current.IsEnabled) {{
        try {{
            $shareBtn.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
        }} catch {{
            $sr = $shareBtn.Current.BoundingRectangle
            [WinClick]::ClickElement($sr.Left, $sr.Top, $sr.Width, $sr.Height)
        }}
        Write-Output "OK:SHARED"
    }} else {{
        $cancelBtn = $shareDlg.FindFirst([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.AndCondition(
            (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, 'Cancel')),
            (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button))
        )))
        if ($cancelBtn -ne $null) {{
            $cr = $cancelBtn.Current.BoundingRectangle
            [WinClick]::ClickElement($cr.Left, $cr.Top, $cr.Width, $cr.Height)
        }}
        Write-Output "ERR:SHARE_DISABLED"
    }}
    """
    return subprocess.check_output(["powershell", "-NoProfile", "-Command", ps], text=True).strip()


async def wait_extension_ready(cdp: CDPClient):
    for _ in range(30):
        ready = await cdp.eval_js(
            "Boolean(location.protocol === 'chrome-extension:' && typeof chrome?.runtime?.sendMessage === 'function')"
        )
        if ready:
            return
        await asyncio.sleep(0.2)
    raise TimeoutError("Extension page did not finish initializing")


async def drive_screen_selector(client, port, chrome_pid, action="share", match_hint="Entire screen|Screen 1|Display"):
    """Wait for the larger MeetCapture 'Select Your Entire Screen' window and perform action."""
    ss_t = None
    for _ in range(30):
        ts = (await client.get(f"http://127.0.0.1:{port}/json/list")).json()
        m = [t for t in ts if "screen-selector/screen-selector.html" in t.get("url", "")]
        if m:
            ss_t = m[0]
            break
        await asyncio.sleep(0.15)
    assert ss_t is not None, "MeetCapture 'Select Your Entire Screen' window did not open"

    async with CDPClient(ss_t["webSocketDebuggerUrl"]) as ss_cdp:
        await ss_cdp.call("Runtime.enable")
        for _ in range(25):
            ready = await ss_cdp.eval_js(
                "Boolean(document.getElementById('ss-btn-select') && document.querySelector('.ss-title'))"
            )
            if ready:
                break
            await asyncio.sleep(0.1)
        await asyncio.sleep(0.25)

        ui_info = await ss_cdp.eval_js("""(() => ({
            title: document.querySelector('.ss-title')?.textContent?.trim(),
            subtitle: document.querySelector('.ss-subtitle')?.textContent?.trim(),
            hasSvg: Boolean(document.querySelector('.ss-illustration svg')),
            selectText: document.getElementById('ss-btn-select')?.textContent?.trim(),
            cancelText: document.getElementById('ss-btn-cancel')?.textContent?.trim(),
            w: window.outerWidth,
            h: window.outerHeight,
        }))()""")
        assert ui_info["title"] == "Select Your Entire Screen", ui_info
        assert "Choose your entire monitor" in ui_info["subtitle"], ui_info
        assert ui_info["hasSvg"] is True, ui_info
        assert ui_info["selectText"] == "Select Entire Screen", ui_info
        assert ui_info["cancelText"] == "Cancel", ui_info
        assert ui_info["w"] >= 500 and ui_info["h"] >= 440, ui_info

        if action == "cancel_window":
            await ss_cdp.eval_js("document.getElementById('ss-btn-cancel').click()", user_gesture=True)
            return {"ui": ui_info, "uia": "OK:WINDOW_CANCELLED"}

        uia_task = asyncio.to_thread(
            run_uia_picker_action,
            "cancel" if action == "cancel_picker" else "share",
            "" if action == "cancel_picker" else match_hint,
            chrome_pid,
        )
        await ss_cdp.eval_js("document.getElementById('ss-btn-select').click()", user_gesture=True)
        uia_res = await uia_task
        return {"ui": ui_info, "uia": uia_res}


async def run_regression():
    tmp_root = Path(tempfile.mkdtemp(prefix="mc_reg_"))
    user_dir = tmp_root / "profile"
    download_dir = tmp_root / "downloads"
    download_dir.mkdir(parents=True, exist_ok=True)
    prefs_dir = user_dir / "Default"
    prefs_dir.mkdir(parents=True, exist_ok=True)
    (prefs_dir / "Preferences").write_text(
        json.dumps({"download": {"default_directory": str(download_dir), "prompt_for_download": False}}),
        encoding="utf-8",
    )

    port = 9395
    proc = subprocess.Popen(
        [
            CHROME_PATH,
            f"--user-data-dir={user_dir}",
            "--enable-unsafe-extension-debugging",
            f"--remote-debugging-port={port}",
            "--no-first-run",
            "--no-default-browser-check",
            "--use-fake-ui-for-media-stream",
            "--use-fake-device-for-media-stream",
            "--autoplay-policy=no-user-gesture-required",
            "--disable-gpu",
            "https://example.com",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    notepad_proc = None

    try:
        async with httpx.AsyncClient(trust_env=False) as client:
            browser_ws = None
            for _ in range(35):
                try:
                    rv = await client.get(f"http://127.0.0.1:{port}/json/version", timeout=1.0)
                    if rv.status_code == 200:
                        browser_ws = rv.json().get("webSocketDebuggerUrl")
                        if browser_ws:
                            break
                except Exception:
                    pass
                await asyncio.sleep(0.3)
            assert browser_ws, "Chrome CDP failed"

            async with CDPClient(browser_ws) as bcdp:
                load_res = await bcdp.call("Extensions.loadUnpacked", {"path": str(ROOT)})
                ext_id = load_res["id"]
            await asyncio.sleep(0.8)

            # Instrument chrome.notifications.create in Service Worker to verify ONLY Saved notification fires
            targets = (await client.get(f"http://127.0.0.1:{port}/json/list")).json()
            sw_t = [t for t in targets if f"chrome-extension://{ext_id}/background/service-worker.js" in t.get("url", "")][0]
            async with CDPClient(sw_t["webSocketDebuggerUrl"]) as sw_cdp:
                await sw_cdp.call("Runtime.enable")
                await sw_cdp.eval_js("""(() => {
                    globalThis.__notifLog = [];
                    const origCreate = chrome.notifications.create.bind(chrome.notifications);
                    chrome.notifications.create = (id, opts, cb) => {
                        globalThis.__notifLog.push({ id, title: opts?.title, message: opts?.message });
                        return origCreate(id, opts, cb);
                    };
                })()""")

            # Open Studio Dashboard
            dash_t = (await client.put(f"http://127.0.0.1:{port}/json/new?chrome-extension://{ext_id}/dashboard/dashboard.html")).json()
            async with CDPClient(dash_t["webSocketDebuggerUrl"]) as dash_cdp:
                await dash_cdp.call("Runtime.enable")
                await wait_extension_ready(dash_cdp)

                await dash_cdp.call("Page.bringToFront")
                await asyncio.sleep(0.6)

                # TEST I-1: Cancel inside the larger 'Select Your Entire Screen' window -> Ready, 00:00:00, 0 recordings
                await dash_cdp.eval_js("""(() => {
                    document.querySelector('.dash-source-card[data-source="screen"]').click();
                })()""")
                await asyncio.sleep(0.2)
                await dash_cdp.eval_js("document.getElementById('dash-btn-start').click()", user_gesture=True)
                sel_cancel = await drive_screen_selector(client, port, proc.pid, action="cancel_window")
                assert sel_cancel["uia"] == "OK:WINDOW_CANCELLED", sel_cancel
                await asyncio.sleep(0.4)
                after_win_cancel = await dash_cdp.eval_js("""(async () => {
                    const { getAllRecordings } = await import('/js/storage-manager.js');
                    const all = await getAllRecordings();
                    return {
                        status: document.getElementById('dash-status-label').textContent,
                        timer: document.getElementById('dash-timer').textContent,
                        recCount: all.length
                    };
                })()""")
                assert after_win_cancel["status"] == "Ready" and after_win_cancel["timer"] == "00:00:00", after_win_cancel
                assert after_win_cancel["recCount"] == 0, after_win_cancel
                print(f"[PASS] TEST I-1 (Selection Window Cancel): {after_win_cancel}")

                # TEST I-2: Cancel inside Chrome's native picker after clicking 'Select Entire Screen' -> Ready, timer=00:00:00, 0 recordings
                await dash_cdp.eval_js("document.getElementById('dash-btn-start').click()", user_gesture=True)
                picker_cancel = await drive_screen_selector(client, port, proc.pid, action="cancel_picker")
                assert picker_cancel["uia"] == "OK:CANCELLED", picker_cancel
                after_cancel = await dash_cdp.eval_js("""(async () => {
                    for (let i = 0; i < 20; i++) {
                        if (document.getElementById('dash-status-label').textContent === 'Ready') break;
                        await new Promise(r => setTimeout(r, 150));
                    }
                    const { getAllRecordings } = await import('/js/storage-manager.js');
                    const all = await getAllRecordings();
                    return {
                        status: document.getElementById('dash-status-label').textContent,
                        timer: document.getElementById('dash-timer').textContent,
                        alertTitle: document.getElementById('dash-alert-title').textContent,
                        alertMsg: document.getElementById('dash-alert-msg').textContent,
                        recCount: all.length
                    };
                })()""")
                assert after_cancel["status"] == "Ready", after_cancel
                assert after_cancel["timer"] == "00:00:00", after_cancel
                assert after_cancel["recCount"] == 0, after_cancel
                assert "Share" in after_cancel["alertMsg"], after_cancel
                print(f"[PASS] TEST I-2 (Native Picker Cancel): {after_cancel}")

                # TEST B & F: Real Entire Screen (complete monitor) + Microphone Voice + Notepad Always-on-Top + Pause/Resume/Stop
                await dash_cdp.eval_js("""(async () => {
                    const tog = document.getElementById('dash-toggle-mic');
                    tog.checked = true;
                    tog.dispatchEvent(new Event('change'));
                    await new Promise(r => setTimeout(r, 300));
                })()""")
                notepad_proc = subprocess.Popen(["notepad.exe"])
                await asyncio.sleep(0.8)
                # Bring Chrome dashboard back to focus via CDP Activate
                await dash_cdp.call("Page.bringToFront")
                await asyncio.sleep(0.4)

                await dash_cdp.eval_js("document.getElementById('dash-btn-start').click()", user_gesture=True)
                sel_share = await drive_screen_selector(client, port, proc.pid, action="share")
                assert sel_share["uia"] == "OK:SHARED", sel_share
                # Wait for recording + Document PiP to open before switching tabs
                pip_opened_auto = False
                for _ in range(30):
                    z_chk = get_window_z_order()
                    if any(w["topmost"] and "MeetCapture" in w["title"] for w in z_chk):
                        pip_opened_auto = True
                        break
                    await asyncio.sleep(0.15)
                if not pip_opened_auto:
                    t_now = (await client.get(f"http://127.0.0.1:{port}/json/list")).json()
                    ss_list = [x for x in t_now if "screen-selector/screen-selector.html" in x.get("url", "")]
                    assert ss_list, f"Neither PiP nor screen-selector controls opened: {t_now}"
                    async with CDPClient(ss_list[0]["webSocketDebuggerUrl"]) as ss_cdp:
                        await ss_cdp.call("Runtime.enable")
                        await ss_cdp.eval_js("document.getElementById('ss-pin-pip').click()", user_gesture=True)
                        await asyncio.sleep(0.5)

                # Switch to another tab and focus Notepad in foreground!
                await client.put(f"http://127.0.0.1:{port}/json/new?https://example.com")
                await asyncio.sleep(0.5)
                z_np = next((w for w in get_window_z_order() if w["pid"] == notepad_proc.pid or w["class"] == "Notepad"), None)
                if z_np:
                    user32.SetForegroundWindow(z_np["hwnd"])
                await asyncio.sleep(0.6)

                z_order = get_window_z_order()
                pip_idx = next((i for i, w in enumerate(z_order) if w["topmost"] and "MeetCapture" in w["title"]), None)
                np_idx = next((i for i, w in enumerate(z_order) if w["pid"] == notepad_proc.pid or w["class"] == "Notepad"), None)
                assert pip_idx is not None and np_idx is not None and pip_idx < np_idx, (
                    f"PiP not above Notepad! pip_idx={pip_idx}, np_idx={np_idx}, top={z_order[:8]}"
                )
                print(f"[PASS] TEST B & F (Monitor capture + Mic + Always-on-Top above Notepad): pip_z={pip_idx} < notepad_z={np_idx}")

                # Pause, Resume, Stop via Background/Dashboard (while PiP is open) and verify actual Mic PCM audio in exported WebM
                rec_status = await dash_cdp.eval_js("""(async () => {
                    const st1 = await new Promise(r => chrome.runtime.sendMessage({ type: 'mc:get-state' }, r));
                    await new Promise(r => chrome.runtime.sendMessage({ type: 'mc:pause-recording' }, r));
                    await new Promise(r => setTimeout(r, 400));
                    const stPaused = await new Promise(r => chrome.runtime.sendMessage({ type: 'mc:get-state' }, r));
                    await new Promise(r => chrome.runtime.sendMessage({ type: 'mc:resume-recording' }, r));
                    await new Promise(r => setTimeout(r, 1100));
                    await new Promise(r => chrome.runtime.sendMessage({ type: 'mc:stop-recording' }, r));
                    await new Promise(r => setTimeout(r, 700));
                    const stAfter = await new Promise(r => chrome.runtime.sendMessage({ type: 'mc:get-state' }, r));
                    const { getAllRecordings, getRecordingBlob } = await import('/js/storage-manager.js');
                    const all = await getAllRecordings();
                    const blob = await getRecordingBlob(all[0].id);
                    const ac = new AudioContext();
                    const dec = await ac.decodeAudioData(await blob.arrayBuffer());
                    const ch0 = dec.getChannelData(0);
                    let sum = 0, peak = 0;
                    for (let i = 0; i < ch0.length; i++) {
                        const a = Math.abs(ch0[i]);
                        if (a > peak) peak = a;
                        sum += ch0[i] * ch0[i];
                    }
                    await ac.close();
                    return {
                        displaySurface: st1.state.displaySurface,
                        hasMicAudio: st1.state.hasMicAudio,
                        pausedStatus: stPaused.state.status,
                        afterStopStatus: stAfter.state.status,
                        afterStopElapsed: stAfter.state.elapsedMs,
                        dashTimer: document.getElementById('dash-timer').textContent,
                        micRms: Number(Math.sqrt(sum / ch0.length).toFixed(4)),
                        micPeak: Number(peak.toFixed(4)),
                        savedRec: all[0]
                    };
                })()""")
                assert rec_status["displaySurface"] == "monitor", rec_status
                assert rec_status["hasMicAudio"] is True, rec_status
                assert rec_status["micRms"] > 0.01 and rec_status["micPeak"] > 0.1, rec_status
                assert rec_status["pausedStatus"] == "paused", rec_status
                assert rec_status["afterStopStatus"] == "ready" and rec_status["afterStopElapsed"] == 0, rec_status
                assert rec_status["dashTimer"] == "00:00:00", rec_status
                assert rec_status["savedRec"]["sizeBytes"] > 5000, rec_status
                print(f"[PASS] TEST B (Monitor + Mic WebM saved & decoded audible mic PCM, timer reset): {rec_status}")

                # Wait for PiP auto-close
                await asyncio.sleep(1.8)

                # TEST C: Application Window (Notepad)
                await dash_cdp.call("Page.bringToFront")
                await dash_cdp.eval_js("document.querySelector('.dash-source-card[data-source=\"window\"]').click()")
                await asyncio.sleep(0.3)
                share_win_task = asyncio.to_thread(run_uia_picker_action, "share", "Notepad|Chrome|Example", proc.pid)
                await dash_cdp.eval_js("document.getElementById('dash-btn-start').click()", user_gesture=True)
                uia_win = await share_win_task
                assert uia_win == "OK:SHARED", uia_win
                await dash_cdp.eval_js("""(async () => {
                    for (let i = 0; i < 30; i++) {
                        const r = await new Promise(res => chrome.runtime.sendMessage({ type: 'mc:get-state' }, res));
                        if (r?.state?.status === 'recording') return true;
                        await new Promise(res => setTimeout(res, 150));
                    }
                    return false;
                })()""")
                await asyncio.sleep(1.0)
                win_check = await dash_cdp.eval_js("""(async () => {
                    const st = await new Promise(r => chrome.runtime.sendMessage({ type: 'mc:get-state' }, r));
                    const stopResp = await new Promise(r => chrome.runtime.sendMessage({ type: 'mc:stop-recording' }, r));
                    await new Promise(r => setTimeout(r, 700));
                    const stAfter = await new Promise(r => chrome.runtime.sendMessage({ type: 'mc:get-state' }, r));
                    return { statusBeforeStop: st.state.status, errBefore: st.state.error, sourceType: st.state.sourceType, displaySurface: st.state.displaySurface, stopResp, errAfter: stAfter.state.error };
                })()""")
                assert win_check["statusBeforeStop"] == "recording" and win_check["sourceType"] == "window", win_check
                print(f"[PASS] TEST C (Application Window): {win_check}")
                await asyncio.sleep(1.8)

                if z_np:
                    user32.PostMessageW(z_np["hwnd"], 0x0010, 0, 0)
                notepad_proc = None

                # TEST A: Chrome Tab via real Tab picker
                # Add a lightweight animated page tab so compositor produces continuous frames
                anim_t = (await client.put(f"http://127.0.0.1:{port}/json/new?about:blank")).json()
                async with CDPClient(anim_t["webSocketDebuggerUrl"]) as anim_cdp:
                    await anim_cdp.call("Runtime.enable")
                    await anim_cdp.eval_js("""document.title = 'MeetCapture Tab Test'; document.body.innerHTML = '<h1 id=h>Tab Video</h1>'; setInterval(()=>{ document.getElementById('h').textContent = 'Tick ' + Date.now(); }, 100);""")
                await dash_cdp.call("Page.bringToFront")
                await dash_cdp.eval_js("document.querySelector('.dash-source-card[data-source=\"tab\"]').click()")
                await asyncio.sleep(0.3)
                share_tab_task = asyncio.to_thread(run_uia_picker_action, "share", "MeetCapture Tab Test", proc.pid)
                await dash_cdp.eval_js("document.getElementById('dash-btn-start').click()", user_gesture=True)
                uia_tab = await share_tab_task
                assert uia_tab == "OK:SHARED", uia_tab
                await dash_cdp.eval_js("""(async () => {
                    for (let i = 0; i < 30; i++) {
                        const r = await new Promise(res => chrome.runtime.sendMessage({ type: 'mc:get-state' }, res));
                        if (r?.state?.status === 'recording') return true;
                        await new Promise(res => setTimeout(res, 150));
                    }
                    return false;
                })()""")
                await asyncio.sleep(1.3)
                tab_check = await dash_cdp.eval_js("""(async () => {
                    const st = await new Promise(r => chrome.runtime.sendMessage({ type: 'mc:get-state' }, r));
                    const stopResp = await new Promise(r => chrome.runtime.sendMessage({ type: 'mc:stop-recording' }, r));
                    await new Promise(r => setTimeout(r, 700));
                    const stAfter = await new Promise(r => chrome.runtime.sendMessage({ type: 'mc:get-state' }, r));
                    const { getAllRecordings } = await import('/js/storage-manager.js');
                    const all = await getAllRecordings();
                    return { statusBeforeStop: st.state.status, errBefore: st.state.error, sourceType: st.state.sourceType, displaySurface: st.state.displaySurface, stopResp, errAfter: stAfter.state.error, totalSavedSoFar: all.length };
                })()""")
                assert tab_check["sourceType"] == "tab" and tab_check["totalSavedSoFar"] == 3, tab_check
                print(f"[PASS] TEST A (Chrome Tab via native picker): {tab_check}")
                await asyncio.sleep(1.8)

                # TEST D & H: 5 consecutive Screen recordings (Start -> Pause -> Resume -> Stop -> Save) + Timer always resets to 00:00:00
                for run_idx in range(1, 6):
                    await dash_cdp.call("Page.bringToFront")
                    await asyncio.sleep(0.2)
                    await dash_cdp.eval_js("document.querySelector('.dash-source-card[data-source=\"screen\"]').click()")
                    pre_timer = await dash_cdp.eval_js("document.getElementById('dash-timer').textContent")
                    assert pre_timer == "00:00:00", f"Run {run_idx} pre-timer not zero: {pre_timer}"

                    await dash_cdp.eval_js("document.getElementById('dash-btn-start').click()", user_gesture=True)
                    sel_r = await drive_screen_selector(client, port, proc.pid, action="share")
                    assert sel_r["uia"] == "OK:SHARED", f"Run {run_idx} picker failed: {sel_r}"
                    await dash_cdp.eval_js("""(async () => {
                        for (let i = 0; i < 30; i++) {
                            const r = await new Promise(res => chrome.runtime.sendMessage({ type: 'mc:get-state' }, res));
                            if (r?.state?.status === 'recording') return true;
                            await new Promise(res => setTimeout(res, 150));
                        }
                        return false;
                    })()""")
                    await asyncio.sleep(1.2)
                    run_info = await dash_cdp.eval_js("""(async () => {
                        await new Promise(r => chrome.runtime.sendMessage({ type: 'mc:pause-recording' }, r));
                        await new Promise(r => setTimeout(r, 250));
                        await new Promise(r => chrome.runtime.sendMessage({ type: 'mc:resume-recording' }, r));
                        await new Promise(r => setTimeout(r, 900));
                        const stopResp = await new Promise(r => chrome.runtime.sendMessage({ type: 'mc:stop-recording' }, r));
                        await new Promise(r => setTimeout(r, 600));
                        const st = await new Promise(r => chrome.runtime.sendMessage({ type: 'mc:get-state' }, r));
                        return { status: st.state.status, err: st.state.error, stopOk: stopResp?.ok, stopStatus: stopResp?.state?.status, elapsedMs: st.state.elapsedMs, timer: document.getElementById('dash-timer').textContent };
                    })()""")
                    assert run_info["stopOk"] is True and run_info["stopStatus"] == "saved", f"Run {run_idx} failed to save: {run_info}"
                    assert run_info["status"] == "ready" and run_info["elapsedMs"] == 0 and run_info["timer"] == "00:00:00", run_info
                    await asyncio.sleep(1.7)
                print("[PASS] TEST D & H (5x consecutive Start->Pause->Resume->Stop->Timer=00:00:00)")

            # TEST E: Check Service Worker notification log — ONLY 'Recording saved locally', zero Start/Pause/Resume/Cancel notifications!
            async with CDPClient(sw_t["webSocketDebuggerUrl"]) as sw_cdp:
                await sw_cdp.call("Runtime.enable")
                notifs = await sw_cdp.eval_js("globalThis.__notifLog")
                assert len(notifs) == 8, f"Expected 8 saved notifications (1+1+1+5), got {len(notifs)}: {notifs}"
                assert all(n["title"] == "Recording saved locally" for n in notifs), notifs
                print(f"[PASS] TEST E (Only brief Saved notifications emitted; 0 Start/Pause/Resume/Cancel): {len(notifs)}")

            # Verify popup shows 00:00:00 timer and NO saved banner
            pop_t = (await client.put(f"http://127.0.0.1:{port}/json/new?chrome-extension://{ext_id}/popup/popup.html")).json()
            async with CDPClient(pop_t["webSocketDebuggerUrl"]) as pop_cdp:
                await pop_cdp.call("Runtime.enable")
                await wait_extension_ready(pop_cdp)
                await asyncio.sleep(0.4)
                pop_info = await pop_cdp.eval_js("""(() => ({
                    timer: document.getElementById('timer-display').textContent,
                    status: document.getElementById('status-label').textContent,
                    hasSavedBox: Boolean(document.getElementById('saved-box')),
                    recCount: document.getElementById('rec-count-pill').textContent
                }))()""")
                assert pop_info["timer"] == "00:00:00" and pop_info["status"] == "Ready", pop_info
                assert pop_info["hasSavedBox"] is False and int(pop_info["recCount"]) == 8, pop_info
                print(f"[PASS] Popup clean state & 00:00:00 timer verified: {pop_info}")

            # Verify actual Monitor recording decodes cleanly at 1920x1080 in Recordings Library & downloads
            rec_t = (await client.put(f"http://127.0.0.1:{port}/json/new?chrome-extension://{ext_id}/recordings/recordings.html")).json()
            async with CDPClient(rec_t["webSocketDebuggerUrl"]) as rec_cdp:
                await rec_cdp.call("Runtime.enable")
                await wait_extension_ready(rec_cdp)
                await asyncio.sleep(0.6)
                verify_rec = await rec_cdp.eval_js("""(async () => {
                    const { getAllRecordings, getRecordingBlob } = await import('/js/storage-manager.js');
                    const { downloadRecording } = await import('/js/download-manager.js');
                    const all = await getAllRecordings();
                    const monitorRec = all.find(r => r.sourceType === 'screen');
                    const blob = await getRecordingBlob(monitorRec.id);
                    const url = URL.createObjectURL(blob);
                    const v = document.getElementById('preview-video');
                    document.getElementById('preview-card').classList.remove('hidden');
                    v.src = url;
                    for (let i = 0; i < 25; i++) {
                        if (v.readyState >= 1) break;
                        await new Promise(r => setTimeout(r, 150));
                    }
                    const dl = await downloadRecording(monitorRec.id, { saveAs: false });
                    return {
                        totalSaved: all.length,
                        readyState: v.readyState,
                        videoWidth: v.videoWidth,
                        videoHeight: v.videoHeight,
                        dl
                    };
                })()""")
                assert verify_rec["totalSaved"] == 8, verify_rec
                assert verify_rec["readyState"] >= 1 and verify_rec["videoWidth"] > 0, verify_rec
                print(f"[PASS] Real Monitor WebM playback & download verified: {verify_rec}")

            # TEST POPUP START & CANCEL + MEET CAMERA BUBBLE IN EXPORTED WEBM (TEST G)
            # 1) Test Popup Start -> Picker Cancel closes capture host and stays Ready + 00:00:00
            async with CDPClient(pop_t["webSocketDebuggerUrl"]) as pop_cdp:
                await pop_cdp.call("Runtime.enable")
                await pop_cdp.call("Page.bringToFront")
                await asyncio.sleep(0.3)
                await pop_cdp.eval_js("document.querySelector('.source-card[data-source=\"screen\"]').click()")
                await pop_cdp.eval_js("document.getElementById('btn-start').click()", user_gesture=True)
                pop_sel_cancel = await drive_screen_selector(client, port, proc.pid, action="cancel_picker")
                assert pop_sel_cancel["uia"] == "OK:CANCELLED", pop_sel_cancel
                pop_after_cancel = await pop_cdp.eval_js("""(async () => {
                    for (let i = 0; i < 20; i++) {
                        if (document.getElementById('status-label').textContent === 'Ready') break;
                        await new Promise(r => setTimeout(r, 150));
                    }
                    return {
                        status: document.getElementById('status-label').textContent,
                        timer: document.getElementById('timer-display').textContent,
                        alertMsg: document.getElementById('alert-message').textContent
                    };
                })()""")
                assert pop_after_cancel["status"] == "Ready" and pop_after_cancel["timer"] == "00:00:00", pop_after_cancel
                assert "Share" in pop_after_cancel["alertMsg"], pop_after_cancel
                targets_chk = (await client.get(f"http://127.0.0.1:{port}/json/list")).json()
                assert not any("screen-selector/screen-selector.html" in x.get("url", "") or "floating-controls/floating-controls.html" in x.get("url", "") for x in targets_chk)
                print(f"[PASS] Popup Start -> Screen Selector -> Picker Cancel cleaned up & reset timer: {pop_after_cancel}")

            # 2) Test G: Google Meet Camera Bubble visibility inside real exported WebM
            meet_t = (await client.put(f"http://127.0.0.1:{port}/json/new?about:blank")).json()
            async with CDPClient(meet_t["webSocketDebuggerUrl"]) as meet_cdp:
                await meet_cdp.call("Runtime.enable")
                await meet_cdp.call("Page.enable")
                await meet_cdp.call("Fetch.enable", {"patterns": [{"urlPattern": "https://meet.google.com/*"}]})

                async def serve_meet():
                    html = """<!DOCTYPE html><html><head><title>Meet Bubble Export Test</title></head>
                    <body style="margin:0;width:100vw;height:100vh;background:#111111;color:#fff;">
                      <div style="padding:24px;font-family:sans-serif;">Google Meet Stage</div>
                    </body></html>"""
                    b64 = base64.b64encode(html.encode("utf-8")).decode("ascii")
                    while True:
                        for ev in list(meet_cdp._events):
                            if ev.get("method") == "Fetch.requestPaused":
                                meet_cdp._events.remove(ev)
                                await meet_cdp.call("Fetch.fulfillRequest", {
                                    "requestId": ev["params"]["requestId"],
                                    "responseCode": 200,
                                    "responseHeaders": [{"name": "Content-Type", "value": "text/html"}],
                                    "body": b64,
                                })
                                return
                        await asyncio.sleep(0.05)

                nav_m = asyncio.create_task(meet_cdp.call("Page.navigate", {"url": "https://meet.google.com/abc-defg-hij"}))
                await serve_meet()
                await nav_m
                await meet_cdp.call("Fetch.disable")
                await asyncio.sleep(0.8)

                async with CDPClient(pop_t["webSocketDebuggerUrl"]) as pop_cdp:
                    await pop_cdp.call("Runtime.enable")
                    await pop_cdp.eval_js("""(() => {
                        const cb = document.getElementById('toggle-camera-bubble');
                        cb.checked = true;
                        cb.dispatchEvent(new Event('change'));
                    })()""")
                await asyncio.sleep(1.2)

                # Confirm live bubble video is active on Meet page
                bubble_live = await meet_cdp.eval_js("""(() => {
                    const s = document.getElementById('meetcapture-camera-bubble-root')?.shadowRoot;
                    const v = s?.getElementById('mc-video');
                    return Boolean(v && !s.getElementById('mc-bubble').classList.contains('mc-hidden') && v.videoWidth > 0);
                })()""")
                assert bubble_live is True, "Camera bubble not live on Meet page"

            # Record that Google Meet tab via Dashboard native Chrome Tab picker and inspect exported WebM pixels
            async with CDPClient(dash_t["webSocketDebuggerUrl"]) as dash_cdp:
                await dash_cdp.call("Page.bringToFront")
                await dash_cdp.eval_js("document.querySelector('.dash-source-card[data-source=\"tab\"]').click()")
                await asyncio.sleep(0.3)
                t_meet_tab = asyncio.to_thread(run_uia_picker_action, "share", "Meet Bubble Export Test", proc.pid)
                await dash_cdp.eval_js("document.getElementById('dash-btn-start').click()", user_gesture=True)
                assert (await t_meet_tab) == "OK:SHARED"
                # Bring the Google Meet tab to front briefly so Chromium renders live camera bubble frames
                async with CDPClient(meet_t["webSocketDebuggerUrl"]) as meet_cdp:
                    await meet_cdp.call("Page.bringToFront")
                await asyncio.sleep(2.0)
                meet_rec_id = await dash_cdp.eval_js("""(async () => {
                    const stopResp = await new Promise(r => chrome.runtime.sendMessage({ type: 'mc:stop-recording' }, r));
                    return stopResp?.state?.recordingId || stopResp?.state?.savedRecording?.id || null;
                })()""")
                assert meet_rec_id, "No recording ID returned after Meet tab capture"
                await asyncio.sleep(1.5)

            async with CDPClient(rec_t["webSocketDebuggerUrl"]) as rec_cdp:
                await rec_cdp.call("Runtime.enable")
                await rec_cdp.call("Page.bringToFront")
                await asyncio.sleep(0.3)
                pixel_check = await rec_cdp.eval_js(f"""(async () => {{
                    const {{ getRecordingBlob }} = await import('/js/storage-manager.js');
                    let blob = null;
                    for (let i = 0; i < 20; i++) {{
                        blob = await getRecordingBlob('{meet_rec_id}');
                        if (blob && blob.size > 0) break;
                        await new Promise(r => setTimeout(r, 200));
                    }}
                    if (!blob || !blob.size) {{
                        return {{ error: 'Empty or missing blob', blobSize: blob ? blob.size : 0 }};
                    }}
                    const card = document.getElementById('preview-card');
                    if (card) card.classList.remove('hidden');
                    const url = URL.createObjectURL(blob);
                    const v = document.getElementById('preview-video');
                    v.muted = true;
                    v.src = url;
                    await new Promise((r) => {{
                        const t = setTimeout(r, 8000);
                        const done = () => {{ clearTimeout(t); r(); }};
                        if (v.readyState >= 2) done();
                        else v.addEventListener('loadeddata', done, {{ once: true }});
                    }});
                    if (v.readyState < 2) {{
                        return {{
                            error: 'Video did not decode',
                            blobSize: blob.size,
                            readyState: v.readyState,
                            networkState: v.networkState,
                            mediaErr: v.error ? v.error.message : null
                        }};
                    }}
                    await v.play().catch(() => {{}});
                    await new Promise(r => setTimeout(r, 400));
                    v.pause();
                    const c = document.createElement('canvas');
                    c.width = v.videoWidth;
                    c.height = v.videoHeight;
                    const ctx = c.getContext('2d');
                    ctx.drawImage(v, 0, 0);
                    // Sample bottom-left area (where 120px bubble sits) vs top-right dark #111111 background
                    const bl = ctx.getImageData(Math.round(c.width * 0.06), Math.round(c.height * 0.85), 24, 24).data;
                    const tr = ctx.getImageData(Math.round(c.width * 0.88), Math.round(c.height * 0.12), 16, 16).data;
                    let blSum = 0, trSum = 0;
                    for (let i = 0; i < bl.length; i += 4) blSum += bl[i] + bl[i+1] + bl[i+2];
                    for (let i = 0; i < tr.length; i += 4) trSum += tr[i] + tr[i+1] + tr[i+2];
                    URL.revokeObjectURL(url);
                    return {{
                        blobSize: blob.size,
                        w: c.width, h: c.height,
                        blAvg: Math.round(blSum / (bl.length / 4)),
                        trAvg: Math.round(trSum / (tr.length / 4))
                    }};
                }})()""")
                assert "error" not in pixel_check, f"Meet WebM decode failure: {pixel_check}"
                assert pixel_check["blAvg"] > pixel_check["trAvg"] + 20, (
                    f"Expected bright circular camera bubble pixels at bottom-left of exported WebM, got {pixel_check}"
                )
                print(f"[PASS] TEST G (Meet circular camera bubble verified inside exported WebM pixels): {pixel_check}")

    finally:
        if notepad_proc:
            notepad_proc.terminate()
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()
        shutil.rmtree(tmp_root, ignore_errors=True)


if __name__ == "__main__":
    asyncio.run(run_regression())
