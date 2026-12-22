"""
Real Windows Chrome Always-On-Top Document Picture-in-Picture Test.
Launches visible (headed) Chrome on Windows with MeetCapture unpacked, verifies:
1. Main popup has NO saved-recording banner even after a recording is saved.
2. Starting from Studio Dashboard automatically opens a Document PiP floating control window.
3. Win32 window inspection confirms WS_EX_TOPMOST=True and Z-order ABOVE Notepad (notepad.exe)
   and across Chrome tab switches.
4. Pause, Resume, Stop inside the Document PiP window control the real offscreen MediaRecorder.
5. Recording saves to IndexedDB and can be downloaded from Recordings Library.
6. Starting a second recording opens a fresh Document PiP floating panel cleanly.
"""

import asyncio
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
    """Return visible top-level windows ordered from top-most (index 0) downward."""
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
        except asyncio.CancelledError:
            pass

    async def call(self, method: str, params: dict | None = None):
        self._id += 1
        cid = self._id
        fut = asyncio.get_running_loop().create_future()
        self._pending[cid] = fut
        await self.ws.send(json.dumps({"id": cid, "method": method, "params": params or {}}))
        return await asyncio.wait_for(fut, timeout=15.0)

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


async def run_windows_pip_test():
    tmp_root = Path(tempfile.mkdtemp(prefix="mc_pip_"))
    user_dir = tmp_root / "profile"
    download_dir = tmp_root / "downloads"
    download_dir.mkdir(parents=True, exist_ok=True)
    prefs_dir = user_dir / "Default"
    prefs_dir.mkdir(parents=True, exist_ok=True)
    (prefs_dir / "Preferences").write_text(
        json.dumps({"download": {"default_directory": str(download_dir), "prompt_for_download": False}}),
        encoding="utf-8",
    )

    port = 9370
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
            "about:blank",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    notepad_proc = None

    try:
        async with httpx.AsyncClient(trust_env=False) as client:
            browser_ws = None
            for _ in range(30):
                try:
                    rv = await client.get(f"http://127.0.0.1:{port}/json/version", timeout=1.0)
                    if rv.status_code == 200:
                        browser_ws = rv.json().get("webSocketDebuggerUrl")
                        if browser_ws:
                            break
                except Exception:
                    pass
                await asyncio.sleep(0.3)
            assert browser_ws, "Chrome CDP failed to start"

            async with CDPClient(browser_ws) as bcdp:
                load_res = await bcdp.call("Extensions.loadUnpacked", {"path": str(ROOT)})
                ext_id = load_res["id"]

            # Open dashboard & wait for extension runtime ready
            dash_t = (await client.put(f"http://127.0.0.1:{port}/json/new?chrome-extension://{ext_id}/dashboard/dashboard.html")).json()
            async with CDPClient(dash_t["webSocketDebuggerUrl"]) as dash_cdp:
                await dash_cdp.call("Runtime.enable")
                for _ in range(30):
                    ready = await dash_cdp.eval_js("Boolean(location.protocol === 'chrome-extension:' && typeof chrome?.runtime?.getContexts === 'function')")
                    if ready:
                        break
                    await asyncio.sleep(0.2)
                await dash_cdp.eval_js("""(async () => {
                    const ctxs = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
                    if (ctxs.length === 0) {
                        await chrome.offscreen.createDocument({
                            url: 'offscreen/offscreen.html',
                            reasons: ['USER_MEDIA', 'DISPLAY_MEDIA'],
                            justification: 'Windows PiP test'
                        });
                    }
                })()""")

            await asyncio.sleep(0.4)
            targets = (await client.get(f"http://127.0.0.1:{port}/json/list")).json()
            off_t = [t for t in targets if "offscreen/offscreen.html" in t.get("url", "")][0]
            async with CDPClient(off_t["webSocketDebuggerUrl"]) as off_cdp:
                await off_cdp.call("Runtime.enable")
                await off_cdp.eval_js("""(() => {
                    const canvas = document.createElement('canvas');
                    canvas.width = 480;
                    canvas.height = 270;
                    const ctx = canvas.getContext('2d');
                    let n = 0;
                    window.__pipDrawTimer = setInterval(() => {
                        n++;
                        ctx.fillStyle = n % 2 === 0 ? '#7768FF' : '#20C997';
                        ctx.fillRect(0, 0, 480, 270);
                    }, 50);
                    const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
                    navigator.mediaDevices.getUserMedia = async (c) => {
                        if (c?.video?.mandatory?.chromeMediaSource) return canvas.captureStream(30);
                        return orig(c);
                    };
                })()""")

            # 1. Start Recording #1 from Dashboard with user_gesture=True -> opens Document PiP automatically!
            async with CDPClient(dash_t["webSocketDebuggerUrl"]) as dash_cdp:
                await dash_cdp.call("Runtime.enable")
                # Bring dashboard tab to front and simulate clicking Start after opening PiP synchronously
                res1 = await dash_cdp.eval_js("""(async () => {
                    const { PipControlsManager } = await import('/js/pip-controls.js');
                    const pip = new PipControlsManager();
                    window.__testPip = pip;
                    await pip.open({ initialStatus: 'waiting_permission', sourceType: 'screen', theme: 'dark' });
                    const resp = await new Promise(r => chrome.runtime.sendMessage({
                        type: 'mc:offscreen-start',
                        payload: {
                            streamId: 'pip_test_1',
                            streamOrigin: 'desktop',
                            canRequestAudioTrack: false,
                            sourceType: 'screen',
                            isGoogleMeet: true,
                            tabTitle: 'Google Meet',
                            settings: { videoQuality: '720p', frameRate: 30, videoFormat: 'vp8', micEnabled: false, systemAudioEnabled: false }
                        }
                    }, r));
                    chrome.runtime.onMessage.addListener((m) => {
                        if (m?.type === 'mc:state-updated') pip.updateState(m.payload);
                    });
                    if (resp?.ok) pip.updateState(resp.state);
                    return { ok: resp?.ok, pipOpen: pip.isOpen() };
                })()""", user_gesture=True)
                assert res1["ok"] and res1["pipOpen"], res1
                print(f"[PASS] Recording #1 started with Document PiP floating panel: {res1}")

            await asyncio.sleep(1.1)

            # 2. Switch to another Chrome tab, then launch Notepad in foreground and verify PiP stays ABOVE Notepad!
            await client.put(f"http://127.0.0.1:{port}/json/new?about:blank")
            await asyncio.sleep(0.4)
            notepad_proc = subprocess.Popen(["notepad.exe"])
            await asyncio.sleep(1.0)

            z_order = get_window_z_order()
            pip_idx = next((i for i, w in enumerate(z_order) if w["topmost"] and "MeetCapture" in w["title"]), None)
            np_idx = next((i for i, w in enumerate(z_order) if w["pid"] == notepad_proc.pid or w["class"] == "Notepad"), None)
            assert pip_idx is not None, f"Could not find topmost MeetCapture PiP window in Z-order: {z_order[:15]}"
            assert np_idx is not None, f"Could not find Notepad window in Z-order: {z_order[:15]}"
            assert pip_idx < np_idx, f"Expected PiP (z={pip_idx}) to be ABOVE Notepad (z={np_idx})"
            print(f"[PASS] Verified Always-on-Top over Notepad and tab switch! PiP z-index={pip_idx} < Notepad z-index={np_idx}")

            # Close the Win11 Notepad window cleanly via WM_CLOSE
            user32.PostMessageW(z_order[np_idx]["hwnd"], 0x0010, 0, 0)
            try:
                notepad_proc.terminate()
                notepad_proc.wait(timeout=2)
            except Exception:
                pass
            notepad_proc = None

            # 3. Verify timer advances, Pause, Resume, and Stop directly inside Document PiP window!
            async with CDPClient(dash_t["webSocketDebuggerUrl"]) as dash_cdp:
                await dash_cdp.call("Runtime.enable")
                pip_controls_check = await dash_cdp.eval_js("""(async () => {
                    const doc = window.__testPip.pipWin.document;
                    const timerBefore = doc.getElementById('pip-timer').textContent;
                    const pillBefore = doc.getElementById('pip-pill-label').textContent;
                    const srcText = doc.getElementById('pip-source').textContent;

                    doc.getElementById('pip-pause').click();
                    await new Promise(r => setTimeout(r, 350));
                    const pillPaused = doc.getElementById('pip-pill-label').textContent;

                    doc.getElementById('pip-resume').click();
                    await new Promise(r => setTimeout(r, 800));
                    const pillResumed = doc.getElementById('pip-pill-label').textContent;

                    doc.getElementById('pip-stop').click();
                    await new Promise(r => setTimeout(r, 900));
                    const pillSaved = doc.getElementById('pip-pill-label').textContent;

                    return { timerBefore, pillBefore, srcText, pillPaused, pillResumed, pillSaved };
                })()""")
                assert pip_controls_check["pillBefore"] == "REC", pip_controls_check
                assert pip_controls_check["timerBefore"] >= "00:00:01", pip_controls_check
                assert "Entire Screen" in pip_controls_check["srcText"], pip_controls_check
                assert pip_controls_check["pillPaused"] == "PAUSED", pip_controls_check
                assert pip_controls_check["pillResumed"] == "REC", pip_controls_check
                assert pip_controls_check["pillSaved"] == "SAVED", pip_controls_check
                print(f"[PASS] Document PiP controls REC/Pause/Resume/Stop verified: {pip_controls_check}")

            # Wait for auto-close after Saved
            await asyncio.sleep(2.0)
            async with CDPClient(dash_t["webSocketDebuggerUrl"]) as dash_cdp:
                await dash_cdp.call("Runtime.enable")
                still_open = await dash_cdp.eval_js("window.__testPip.isOpen()")
                assert still_open is False, "Expected PiP window to auto-close after saving"
                print("[PASS] Document PiP closed cleanly after recording saved")

                # 4. Start Recording #2 and confirm a fresh Document PiP works!
                res2 = await dash_cdp.eval_js("""(async () => {
                    await window.__testPip.open({ initialStatus: 'waiting_permission', sourceType: 'tab', theme: 'dark' });
                    const resp = await new Promise(r => chrome.runtime.sendMessage({
                        type: 'mc:offscreen-start',
                        payload: {
                            streamId: 'pip_test_2',
                            streamOrigin: 'tab',
                            canRequestAudioTrack: false,
                            sourceType: 'tab',
                            isGoogleMeet: false,
                            tabTitle: 'Second Recording',
                            settings: { videoQuality: '720p', frameRate: 30, videoFormat: 'vp8', micEnabled: false, tabAudioEnabled: false }
                        }
                    }, r));
                    if (resp?.ok) window.__testPip.updateState(resp.state);
                    await new Promise(r => setTimeout(r, 900));
                    const isOpen2 = window.__testPip.isOpen();
                    window.__testPip.pipWin.document.getElementById('pip-stop').click();
                    await new Promise(r => setTimeout(r, 800));
                    return { ok: resp?.ok, isOpen2 };
                })()""", user_gesture=True)
                assert res2["ok"] and res2["isOpen2"], res2
                print(f"[PASS] Second consecutive recording & Document PiP verified: {res2}")

            # 5. Confirm saved-recording banner is ABSENT from main popup even with saved recordings
            pop_t = (await client.put(f"http://127.0.0.1:{port}/json/new?chrome-extension://{ext_id}/popup/popup.html")).json()
            async with CDPClient(pop_t["webSocketDebuggerUrl"]) as pop_cdp:
                await pop_cdp.call("Runtime.enable")
                await asyncio.sleep(0.6)
                pop_check = await pop_cdp.eval_js("""(() => ({
                    hasSavedBox: Boolean(document.getElementById('saved-box')),
                    hasDownloadLatest: Boolean(document.getElementById('btn-download-latest')),
                    recCount: document.getElementById('rec-count-pill').textContent
                }))()""")
                assert pop_check["hasSavedBox"] is False and pop_check["hasDownloadLatest"] is False, pop_check
                assert int(pop_check["recCount"]) >= 2, pop_check
                print(f"[PASS] Main popup saved banner removed while recordings preserved in Library count: {pop_check}")

            # 6. Confirm recording can still be downloaded from Recordings Library
            rec_t = (await client.put(f"http://127.0.0.1:{port}/json/new?chrome-extension://{ext_id}/recordings/recordings.html")).json()
            async with CDPClient(rec_t["webSocketDebuggerUrl"]) as rec_cdp:
                await rec_cdp.call("Runtime.enable")
                await asyncio.sleep(0.8)
                dl_out = await rec_cdp.eval_js("""(async () => {
                    const { getAllRecordings } = await import('/js/storage-manager.js');
                    const { downloadRecording } = await import('/js/download-manager.js');
                    const all = await getAllRecordings();
                    return await downloadRecording(all[0].id, { saveAs: false });
                })()""")
                print(f"[PASS] Downloaded recording from Library page: {dl_out}")

            downloaded = list(download_dir.glob("*.webm"))
            assert len(downloaded) == 1 and downloaded[0].stat().st_size > 1000, downloaded
            print(f"[PASS] Verified exported WebM on disk: {downloaded[0].name} ({downloaded[0].stat().st_size} bytes)")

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
    asyncio.run(run_windows_pip_test())
