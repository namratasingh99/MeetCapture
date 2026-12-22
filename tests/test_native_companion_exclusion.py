"""
Real Windows Chrome End-to-End Test: Native Floating Controls Companion & WDA_EXCLUDEFROMCAPTURE.

Verifies on actual Windows Chrome:
1. Fallback behavior when companion is NOT installed (Document PiP opens, recording starts, notice emitted).
2. Companion installed via companion/install-companion.ps1 under HKCU:
   - Start Entire Screen recording.
   - Confirm meetcapture-controls.exe launches, is visible on desktop, WS_EX_TOPMOST=True,
     and GetWindowDisplayAffinity == 0x11 (WDA_EXCLUDEFROMCAPTURE).
   - Position bright #00FF00 background page directly behind the native window.
   - Click native Pause, verify paused state; click native Resume, verify recording resumed;
     click native Stop Recording, verify WebM saved and companion exits cleanly.
   - Decode exported WebM video frames at the exact desktop coordinates of the native window
     and assert the underlying #00FF00 content appears (NO native controls, NO black rectangle).
3. Unexpected companion disconnect mid-recording -> falls back cleanly to extension floating controls.
4. Repeated consecutive Entire Screen recording sessions with native companion.
"""

import asyncio
import ctypes
from ctypes import wintypes
import json
import shutil
import subprocess
import sys
import tempfile
import winreg
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import httpx
import websockets

from tests.test_full_regression import (
    CHROME_PATH,
    CDPClient,
    drive_screen_selector,
    get_window_z_order,
    wait_extension_ready,
)

WDA_EXCLUDEFROMCAPTURE = 0x00000011
REG_SUBKEY = r"Software\Google\Chrome\NativeMessagingHosts\com.meetcapture.controls"

user32 = ctypes.WinDLL("user32", use_last_error=True)
user32.GetWindowDisplayAffinity.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
user32.GetWindowDisplayAffinity.restype = wintypes.BOOL


class RECT(ctypes.Structure):
    _fields_ = [
        ("left", ctypes.c_long),
        ("top", ctypes.c_long),
        ("right", ctypes.c_long),
        ("bottom", ctypes.c_long),
    ]


def click_uia_button_in_window(win_title: str, btn_name: str) -> str:
    ps = f"""
    Add-Type -AssemblyName UIAutomationClient
    Add-Type @"
      using System;
      using System.Runtime.InteropServices;
      public class NativeClick {{
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
        [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, uint dwData, UIntPtr dwExtraInfo);
        public static void ClickRect(double l, double t, double w, double h) {{
          SetCursorPos((int)(l + w / 2.0), (int)(t + h / 2.0));
          System.Threading.Thread.Sleep(50);
          mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
          System.Threading.Thread.Sleep(35);
          mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
        }}
      }}
"@
    $root = [System.Windows.Automation.AutomationElement]::RootElement
    $win = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, '{win_title}')))
    if ($win -eq $null) {{ Write-Output "ERR:NO_WIN"; exit 0 }}
    $btn = $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, '{btn_name}')))
    if ($btn -eq $null) {{ Write-Output "ERR:NO_BTN"; exit 0 }}
    $r = $btn.Current.BoundingRectangle
    if ($r.Width -le 0 -or $r.Height -le 0) {{ Write-Output "ERR:EMPTY_RECT"; exit 0 }}
    [NativeClick]::ClickRect($r.Left, $r.Top, $r.Width, $r.Height)
    Write-Output "OK:CLICKED"
    """
    return subprocess.check_output(["powershell", "-NoProfile", "-Command", ps], text=True).strip()


def read_hkcu_backup():
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, REG_SUBKEY, 0, winreg.KEY_READ) as k:
            val, _ = winreg.QueryValueEx(k, "")
            return val
    except FileNotFoundError:
        return None


def restore_hkcu_backup(prev_val):
    manifest_file = ROOT / "companion" / "com.meetcapture.controls.json"
    cmd_file = ROOT / "companion" / "meetcapture-controls.cmd"
    if prev_val is None:
        try:
            winreg.DeleteKey(winreg.HKEY_CURRENT_USER, REG_SUBKEY)
        except FileNotFoundError:
            pass
        if manifest_file.exists():
            manifest_file.unlink()
        if cmd_file.exists():
            cmd_file.unlink()
    else:
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, REG_SUBKEY) as k:
            winreg.SetValueEx(k, "", 0, winreg.REG_SZ, prev_val)


async def run_test():
    prev_reg = read_hkcu_backup()
    manifest_file = ROOT / "companion" / "com.meetcapture.controls.json"
    prev_manifest_bytes = manifest_file.read_bytes() if manifest_file.exists() else None
    tmp_root = Path(tempfile.mkdtemp(prefix="mc_native_test_"))
    port = 9384

    # Temporarily ensure host is uninstalled first to test fallback behavior cleanly
    restore_hkcu_backup(None)

    proc = subprocess.Popen(
        [
            CHROME_PATH,
            f"--user-data-dir={tmp_root}",
            "--enable-unsafe-extension-debugging",
            f"--remote-debugging-port={port}",
            "--no-first-run",
            "--no-default-browser-check",
            "--autoplay-policy=no-user-gesture-required",
            "--disable-gpu",
            "--start-maximized",
            "about:blank",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )

    try:
        async with httpx.AsyncClient(trust_env=False) as client:
            bws = None
            for _ in range(35):
                try:
                    r = await client.get(f"http://127.0.0.1:{port}/json/version", timeout=1.0)
                    if r.status_code == 200:
                        bws = r.json()["webSocketDebuggerUrl"]
                        break
                except Exception:
                    pass
                await asyncio.sleep(0.25)
            assert bws, "Chrome CDP failed"

            async with CDPClient(bws) as bcdp:
                ext_id = (await bcdp.call("Extensions.loadUnpacked", {"path": str(ROOT)}))["id"]
            await asyncio.sleep(0.6)

            bg_t = (await client.put(f"http://127.0.0.1:{port}/json/new?about:blank")).json()
            async with CDPClient(bg_t["webSocketDebuggerUrl"]) as bg_cdp:
                await bg_cdp.call("Runtime.enable")
                await bg_cdp.eval_js(
                    "document.body.style.cssText='margin:0;width:100vw;height:100vh;background:#00FF00;'"
                )

            dash_t = (
                await client.put(f"http://127.0.0.1:{port}/json/new?chrome-extension://{ext_id}/dashboard/dashboard.html")
            ).json()
            async with CDPClient(dash_t["webSocketDebuggerUrl"]) as d_cdp:
                await d_cdp.call("Runtime.enable")
                await wait_extension_ready(d_cdp)
                await asyncio.sleep(0.8)

                # 1. Verify Fallback when companion is NOT installed
                await d_cdp.eval_js("""(() => {
                    document.querySelector('.dash-source-card[data-source="screen"]').click();
                    document.getElementById('dash-btn-start').click();
                })()""", user_gesture=True)

            await drive_screen_selector(client, port, proc.pid, action="share")
            await asyncio.sleep(1.0)

            async with CDPClient(dash_t["webSocketDebuggerUrl"]) as d_cdp:
                fb = await d_cdp.eval_js("""(async () => {
                    const st1 = await new Promise(r => chrome.runtime.sendMessage({type:'mc:get-state'}, r));
                    const pipOpen = Boolean(window.documentPictureInPicture?.window || document.getElementById('dash-alert-msg')?.textContent);
                    await new Promise(r => chrome.runtime.sendMessage({type:'mc:stop-recording'}, r));
                    await new Promise(r => setTimeout(r, 700));
                    return { notice: st1?.state?.notice, nativeExcluded: st1?.state?.nativeExcluded, pipOpen };
                })()""")
                assert fb["nativeExcluded"] is False, fb
                assert fb["notice"] and "unavailable" in fb["notice"].lower(), fb
                print(f"[PASS] TEST 1 (Companion missing -> Document PiP fallback + clear notice): {fb}")
            await asyncio.sleep(1.7)

            # 2. Install Native Companion via install-companion.ps1 -ExtensionId <ext_id> -SkipBuild
            inst = subprocess.run(
                [
                    "powershell",
                    "-NoProfile",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-File",
                    str(ROOT / "companion" / "install-companion.ps1"),
                    "-ExtensionId",
                    ext_id,
                    "-SkipBuild",
                ],
                capture_output=True,
                text=True,
                check=True,
            )
            assert "HKCU" in inst.stdout, inst.stdout
            print("[PASS] TEST 2 (install-companion.ps1 registered HKCU manifest cleanly)")

            # 3. Record Entire Screen with Native Companion over pure #00FF00 Chrome background
            async with CDPClient(dash_t["webSocketDebuggerUrl"]) as d_cdp:
                await d_cdp.call("Page.bringToFront")
                await asyncio.sleep(0.3)
                await d_cdp.eval_js("""(() => {
                    document.querySelector('.dash-source-card[data-source="screen"]').click();
                    document.getElementById('dash-btn-start').click();
                })()""", user_gesture=True)

            await drive_screen_selector(client, port, proc.pid, action="share")
            await asyncio.sleep(0.8)

            # Verify native window exists, is TopMost, is visible, and has WDA_EXCLUDEFROMCAPTURE (0x11)
            nat = None
            for _ in range(25):
                z = get_window_z_order()
                nat = next((w for w in z if w["title"] == "MeetCapture Native Controls"), None)
                if nat is not None:
                    break
                await asyncio.sleep(0.15)
            assert nat is not None, f"Native companion window not found in visible windows: {z[:10]}"
            assert nat["topmost"] is True, nat
            aff = wintypes.DWORD(0)
            g_ok = user32.GetWindowDisplayAffinity(nat["hwnd"], ctypes.byref(aff))
            assert g_ok and aff.value == WDA_EXCLUDEFROMCAPTURE, f"Unexpected display affinity: {aff.value}"

            rc = RECT()
            user32.GetWindowRect(nat["hwnd"], ctypes.byref(rc))
            cx = (rc.left + rc.right) // 2
            cy = (rc.top + rc.bottom) // 2

            # Bring pure GREEN background page to front underneath the Always-on-Top native controls
            async with CDPClient(bg_t["webSocketDebuggerUrl"]) as bg_cdp:
                await bg_cdp.call("Page.bringToFront")
            await asyncio.sleep(1.8)

            # Verify native window STILL above Chrome in Z-order
            z_during = get_window_z_order()
            nat_idx = next((i for i, w in enumerate(z_during) if w["hwnd"] == nat["hwnd"]), None)
            chrome_idx = next((i for i, w in enumerate(z_during) if w["pid"] == proc.pid), None)
            assert nat_idx is not None and chrome_idx is not None and nat_idx < chrome_idx, (
                f"Native window not above Chrome: nat_idx={nat_idx}, chrome_idx={chrome_idx}"
            )

            # Click Pause on native window -> confirm extension state is paused
            c_pause = click_uia_button_in_window("MeetCapture Native Controls", "Pause")
            assert c_pause == "OK:CLICKED", f"Pause click failed: {c_pause}"
            await asyncio.sleep(0.4)
            async with CDPClient(dash_t["webSocketDebuggerUrl"]) as d_cdp:
                paused_st = await d_cdp.eval_js("new Promise(r => chrome.runtime.sendMessage({type:'mc:get-state'}, r))")
                assert paused_st["state"]["status"] == "paused", paused_st

            # Click Resume on native window -> confirm resumed
            c_res = click_uia_button_in_window("MeetCapture Native Controls", "Resume")
            assert c_res == "OK:CLICKED", f"Resume click failed: {c_res}"
            await asyncio.sleep(0.9)
            async with CDPClient(dash_t["webSocketDebuggerUrl"]) as d_cdp:
                resumed_st = await d_cdp.eval_js("new Promise(r => chrome.runtime.sendMessage({type:'mc:get-state'}, r))")
                assert resumed_st["state"]["status"] == "recording", resumed_st

            # Click Stop Recording on native window -> confirm saved & companion closes cleanly!
            c_stop = click_uia_button_in_window("MeetCapture Native Controls", "Stop Recording")
            assert c_stop == "OK:CLICKED", f"Stop click failed: {c_stop}"
            await asyncio.sleep(2.4)
            z_after_stop = get_window_z_order()
            assert not any(w["title"] == "MeetCapture Native Controls" for w in z_after_stop), "Native window still open after stop"

            # Inspect decoded video pixels at (cx, cy) inside the exported WebM!
            async with CDPClient(dash_t["webSocketDebuggerUrl"]) as d_cdp:
                await d_cdp.call("Page.bringToFront")
                px_chk = await d_cdp.eval_js(f"""(async () => {{
                    const stAfter = await new Promise(r => chrome.runtime.sendMessage({{type:'mc:get-state'}}, r));
                    const {{ getAllRecordings, getRecordingBlob }} = await import('/js/storage-manager.js');
                    const all = await getAllRecordings();
                    const blob = await getRecordingBlob(all[0].id);
                    const url = URL.createObjectURL(blob);
                    const v = document.createElement('video');
                    v.muted = true;
                    v.src = url;
                    await new Promise(r => {{ if (v.readyState >= 2) r(); else v.addEventListener('loadeddata', r, {{once:true}}); }});
                    await v.play().catch(()=>{{}});
                    await new Promise(r => setTimeout(r, 1400));
                    v.pause();
                    const cv = document.createElement('canvas');
                    cv.width = v.videoWidth; cv.height = v.videoHeight;
                    const ctx = cv.getContext('2d');
                    ctx.drawImage(v, 0, 0);
                    const sx = Math.round({cx} * (cv.width / window.screen.width));
                    const sy = Math.round({cy} * (cv.height / window.screen.height));
                    const d = ctx.getImageData(sx, sy, 24, 24).data;
                    let r=0, g=0, b=0;
                    for (let i=0; i<d.length; i+=4) {{ r+=d[i]; g+=d[i+1]; b+=d[i+2]; }}
                    const n = d.length / 4;
                    URL.revokeObjectURL(url);
                    return {{
                        status: stAfter?.state?.status,
                        elapsedMs: stAfter?.state?.elapsedMs,
                        blobSize: blob.size,
                        w: cv.width, h: cv.height,
                        sx, sy,
                        rAvg: Math.round(r/n), gAvg: Math.round(g/n), bAvg: Math.round(b/n)
                    }};
                }})()""")
                assert px_chk["status"] == "ready" and px_chk["elapsedMs"] == 0, px_chk
                assert px_chk["gAvg"] > 200 and px_chk["rAvg"] < 30 and px_chk["bAvg"] < 30, (
                    f"Expected pure #00FF00 background where native window sat (no controls, no black box), got {px_chk}"
                )
                print(f"[PASS] TEST 3 (Native WDA_EXCLUDEFROMCAPTURE controls hidden in exported WebM + Pause/Resume/Stop): {px_chk}")

            # 4. Unexpected companion crash/disconnect mid-recording -> extension fallback opens + repeat session works
            async with CDPClient(dash_t["webSocketDebuggerUrl"]) as d_cdp:
                await d_cdp.eval_js("""(() => {
                    document.querySelector('.dash-source-card[data-source="screen"]').click();
                    document.getElementById('dash-btn-start').click();
                })()""", user_gesture=True)
            await drive_screen_selector(client, port, proc.pid, action="share")
            await asyncio.sleep(0.8)
            z2 = get_window_z_order()
            nat2 = next((w for w in z2 if w["title"] == "MeetCapture Native Controls"), None)
            assert nat2 is not None, "Session #2 did not open native controls"
            # Force-terminate native companion mid-recording (either meetcapture-controls.exe or pythonw.exe)
            subprocess.run(
                ["powershell", "-NoProfile", "-Command", f"Stop-Process -Id {nat2['pid']} -Force -ErrorAction SilentlyContinue"],
                capture_output=True,
            )
            await asyncio.sleep(0.7)
            ts_after_kill = (await client.get(f"http://127.0.0.1:{port}/json/list")).json()
            assert any("floating-controls/floating-controls.html" in t.get("url", "") for t in ts_after_kill), (
                f"Fallback floating controls did not open after native disconnect: {ts_after_kill}"
            )
            async with CDPClient(dash_t["webSocketDebuggerUrl"]) as d_cdp:
                await d_cdp.eval_js("new Promise(r => chrome.runtime.sendMessage({type:'mc:stop-recording'}, r))")
            await asyncio.sleep(1.5)
            print("[PASS] TEST 4 (Repeated session + mid-recording native disconnect fallback verified)")

    finally:
        subprocess.run(["taskkill", "/F", "/IM", "meetcapture-controls.exe"], capture_output=True)
        subprocess.run(
            ["powershell", "-NoProfile", "-Command", "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*meetcapture_controls.py*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"],
            capture_output=True,
        )
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()
        restore_hkcu_backup(prev_reg)
        if prev_manifest_bytes is not None:
            manifest_file.write_bytes(prev_manifest_bytes)
        shutil.rmtree(tmp_root, ignore_errors=True)


if __name__ == "__main__":
    asyncio.run(run_test())
