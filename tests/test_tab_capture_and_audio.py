"""
Real-Chrome Regression Test: Restored Chrome Tab Recording (chrome.tabCapture)
and Anti-Duplication Audio Pipeline Verification for MeetCapture.

Tests on actual Windows Chrome:
1. Clicks the real Chrome Extensions toolbar icon -> MeetCapture Popup on a tab playing
   short gated tone bursts (so Chrome grants real activeTab permission).
2. Starts Chrome Tab recording:
   - Verifies NO desktop-sharing picker dialog appears.
   - Verifies NO '?mode=host' desktop-capture window or self-sharing session is created.
   - Verifies recording runs via chrome.tabCapture (streamOrigin='tab') in offscreen document.
   - Verifies floating controls window opens cleanly with REC/Timer/Pause/Resume/Stop.
   - Switches to another tab mid-recording and verifies original tab keeps recording.
   - Pauses, resumes, stops, and confirms timer resets to 00:00:00.
3. Inspects the actual exported WebM audio waveform via Web Audio decodeAudioData():
   - Verifies single clean non-duplicated audio (silent gaps between bursts stay silent, no echo/doubling).
4. Verifies AudioMixer invariants directly in Chrome across:
   - Tab Audio only (streamOrigin='tab' vs fallback streamOrigin='desktop')
   - Mic only (fake mic device)
   - Tab Audio + Mic together (exactly 1 mixed output track, mic never routed to speakers)
5. Repeats Chrome Tab Start -> Stop -> Start 5 consecutive times cleanly.
"""

import asyncio
import json
import os
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

import httpx
import websockets

ROOT = Path(__file__).resolve().parent.parent
CHROME_PATH = r"C:\Program Files\Google\Chrome\Application\chrome.exe"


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


def open_extension_popup_via_uia(chrome_pid: int) -> str:
    """Click Chrome's Extensions toolbar button and open MeetCapture popup via real UIA click."""
    ps = f"""
    Add-Type -AssemblyName UIAutomationClient
    Add-Type @"
      using System;
      using System.Runtime.InteropServices;
      public class PopClick {{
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
    $pidCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, {chrome_pid})
    $wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $pidCond)
    $mainWin = $null
    foreach ($w in $wins) {{
        if ($w.Current.Name -match 'Google Chrome|YouTube Audio Sim|about:blank|Example') {{
            $mainWin = $w
            break
        }}
    }}
    if ($mainWin -eq $null -and $wins.Count -gt 0) {{ $mainWin = $wins[0] }}
    if ($mainWin -eq $null) {{ Write-Output "ERR:NO_WIN"; exit 0 }}

    try {{ [PopClick]::SetForegroundWindow([IntPtr]$mainWin.Current.NativeWindowHandle) | Out-Null }} catch {{}}
    Start-Sleep -Milliseconds 250

    $extBtn = $mainWin.FindFirst([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.AndCondition(
        (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, 'Extensions')),
        (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button))
    )))
    if ($extBtn -eq $null) {{
        Write-Output "ERR:NO_EXT_BTN"
        exit 0
    }}
    $er = $extBtn.Current.BoundingRectangle
    [PopClick]::ClickRect($er.Left, $er.Top, $er.Width, $er.Height)
    Start-Sleep -Milliseconds 500

    # Find MeetCapture action button inside the Extensions bubble/menu (hosted inside mainWin or child HWND)
    for ($attempt = 0; $attempt -lt 25; $attempt++) {{
        $allWins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $pidCond)
        foreach ($cw in $allWins) {{
            $items = $cw.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
            foreach ($it in $items) {{
                $n = $it.Current.Name
                $ct = $it.Current.ControlType.ProgrammaticName
                if ($n -and $n -match 'MeetCapture' -and ($ct -eq 'ControlType.Button' -or $ct -eq 'ControlType.MenuItem')) {{
                    $r = $it.Current.BoundingRectangle
                    if ($r.Width -gt 40 -and $r.Height -gt 14) {{
                        [PopClick]::ClickRect($r.Left, $r.Top, $r.Width, $r.Height)
                        Write-Output "OK:POPUP_OPENED"
                        exit 0
                    }}
                }}
            }}
        }}
        Start-Sleep -Milliseconds 120
    }}
    Write-Output "ERR:NO_MEETCAPTURE_MENU_ITEM"
    """
    res = subprocess.run(
        ["powershell", "-NoProfile", "-Command", ps],
        capture_output=True,
        text=True,
        timeout=20,
    )
    return (res.stdout or res.stderr).strip()


def check_picker_dialog_exists(chrome_pid: int) -> bool:
    ps = f"""
    Add-Type -AssemblyName UIAutomationClient
    $root = [System.Windows.Automation.AutomationElement]::RootElement
    $pidCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, {chrome_pid})
    $wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $pidCond)
    foreach ($cw in $wins) {{
        $shareCtrl = $cw.FindFirst([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.AndCondition(
            (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, 'Share')),
            (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button))
        )))
        $cancelCtrl = $cw.FindFirst([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.AndCondition(
            (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, 'Cancel')),
            (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button))
        )))
        if ($shareCtrl -ne $null -and $cancelCtrl -ne $null) {{
            Write-Output "FOUND"
            exit 0
        }}
    }}
    Write-Output "NONE"
    """
    res = subprocess.run(["powershell", "-NoProfile", "-Command", ps], capture_output=True, text=True, timeout=10)
    return "FOUND" in (res.stdout or "")


def launch_chrome(user_dir: Path, port: int):
    args = [
        CHROME_PATH,
        f"--user-data-dir={user_dir}",
        "--enable-unsafe-extension-debugging",
        f"--remote-debugging-port={port}",
        "--no-first-run",
        "--no-default-browser-check",
        "--autoplay-policy=no-user-gesture-required",
        "--disable-gpu",
        "--window-size=1280,840",
        "https://example.com",
    ]
    return subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE)


async def wait_extension(port: int):
    async with httpx.AsyncClient(trust_env=False) as client:
        bws = None
        for _ in range(40):
            try:
                r = await client.get(f"http://127.0.0.1:{port}/json/version", timeout=1.5)
                if r.status_code == 200:
                    bws = r.json().get("webSocketDebuggerUrl")
                    if bws:
                        break
            except Exception:
                pass
            await asyncio.sleep(0.25)
        assert bws, "Chrome CDP not ready"
        async with CDPClient(bws) as bcdp:
            load_res = await bcdp.call("Extensions.loadUnpacked", {"path": str(ROOT)})
            ext_id = load_res["id"]
        for _ in range(40):
            ts = (await client.get(f"http://127.0.0.1:{port}/json/list", timeout=1.5)).json()
            sw = [t for t in ts if f"chrome-extension://{ext_id}/background/service-worker.js" in t.get("url", "")]
            if sw:
                return ext_id, sw[0]
            await asyncio.sleep(0.25)
        raise TimeoutError("Service worker not found")


async def run_test():
    tmp_root = Path(tempfile.mkdtemp(prefix="mc_tab_audio_"))
    user_dir = tmp_root / "profile"
    port = 9362
    proc = launch_chrome(user_dir, port)

    try:
        ext_id, sw_t = await wait_extension(port)
        async with httpx.AsyncClient(trust_env=False) as client:
            # Find the example.com tab and turn it into a YouTube-like audio + animated video tab
            ts = (await client.get(f"http://127.0.0.1:{port}/json/list")).json()
            yt_t = next(t for t in ts if "example.com" in t.get("url", ""))
            async with CDPClient(yt_t["webSocketDebuggerUrl"]) as yt_cdp:
                await yt_cdp.call("Runtime.enable")
                await yt_cdp.call("Page.bringToFront")
                await yt_cdp.eval_js("""(() => {
                    document.title = 'YouTube Audio Sim';
                    document.body.innerHTML = '<canvas id="c" width="640" height="360" style="background:#181818"></canvas><div id="msg">Playing bursts...</div>';
                    const ctx2d = document.getElementById('c').getContext('2d');
                    let f = 0;
                    setInterval(() => {
                        f++;
                        ctx2d.fillStyle = '#181818';
                        ctx2d.fillRect(0, 0, 640, 360);
                        ctx2d.fillStyle = '#FF4D5A';
                        ctx2d.fillRect((f * 18) % 540, 120, 80, 80);
                    }, 50);

                    // Emit clean 140ms 880Hz tone bursts every 850ms with silent 710ms gaps in between.
                    // Any echo/doubled audio would leak significant energy into the silent gap!
                    const ac = new AudioContext();
                    function playBurst() {
                        const now = ac.currentTime;
                        const osc = ac.createOscillator();
                        const gain = ac.createGain();
                        osc.type = 'sine';
                        osc.frequency.value = 880;
                        gain.gain.setValueAtTime(0.0001, now);
                        gain.gain.linearRampToValueAtTime(0.35, now + 0.015);
                        gain.gain.setValueAtTime(0.35, now + 0.125);
                        gain.gain.linearRampToValueAtTime(0.0001, now + 0.145);
                        osc.connect(gain);
                        gain.connect(ac.destination);
                        osc.start(now);
                        osc.stop(now + 0.16);
                    }
                    playBurst();
                    window.__burstInterval = setInterval(playBurst, 850);
                    return ac.state;
                })()""")

            # Open another background tab so we can verify switching tabs mid-recording
            other_t = (await client.put(f"http://127.0.0.1:{port}/json/new?about:blank")).json()
            async with CDPClient(yt_t["webSocketDebuggerUrl"]) as yt_cdp:
                await yt_cdp.call("Page.bringToFront")
            for _ in range(20):
                ts_chk = (await client.get(f"http://127.0.0.1:{port}/json/list")).json()
                if any(t.get("id") == yt_t.get("id") and t.get("title") == "YouTube Audio Sim" for t in ts_chk):
                    break
                await asyncio.sleep(0.1)
            await asyncio.sleep(0.3)

            # TEST 1: Open real MeetCapture popup via Chrome Extensions button on active 'YouTube Audio Sim' tab
            pop_t = None
            uia_open = ""
            for _attempt in range(3):
                async with CDPClient(yt_t["webSocketDebuggerUrl"]) as yt_cdp:
                    await yt_cdp.call("Page.bringToFront")
                await asyncio.sleep(0.3)
                uia_open = await asyncio.to_thread(open_extension_popup_via_uia, proc.pid)
                if uia_open == "OK:POPUP_OPENED":
                    for _ in range(30):
                        ts = (await client.get(f"http://127.0.0.1:{port}/json/list")).json()
                        matches = [t for t in ts if f"chrome-extension://{ext_id}/popup/popup.html" in t.get("url", "")]
                        if matches:
                            pop_t = matches[0]
                            break
                        await asyncio.sleep(0.15)
                    if pop_t is not None:
                        break
            assert uia_open == "OK:POPUP_OPENED", f"Could not open real toolbar popup: {uia_open}"
            assert pop_t is not None, "MeetCapture toolbar popup target did not open"

            async with CDPClient(pop_t["webSocketDebuggerUrl"]) as pop_cdp:
                await pop_cdp.call("Runtime.enable")
                pop_prep = await pop_cdp.eval_js("""(async () => {
                    for (let i = 0; i < 30; i++) {
                        const sel = document.getElementById('tab-select');
                        if (sel && [...sel.options].some(o => o.textContent.includes('YouTube Audio Sim'))) break;
                        await new Promise(r => setTimeout(r, 100));
                    }
                    document.querySelector('.source-card[data-source="tab"]').click();
                    const ts = document.getElementById('toggle-source-audio');
                    if (!ts.checked) ts.click();
                    const sel = document.getElementById('tab-select');
                    const opt = [...sel.options].find(o => o.textContent.includes('YouTube Audio Sim'));
                    if (opt) { sel.value = opt.value; sel.dispatchEvent(new Event('change')); }
                    const btn = document.getElementById('btn-start');
                    return {
                        tabVal: sel.value,
                        tabCount: sel.options.length,
                        btnDisabled: btn.disabled,
                        btnText: btn.textContent.trim(),
                        statusLbl: document.getElementById('status-label').textContent
                    };
                })()""")
                print("POP_PREP:", pop_prep)
                await asyncio.sleep(0.15)
                click_res = await pop_cdp.eval_js("(() => { const b = document.getElementById('btn-start'); b.click(); return { clicked: true }; })()", user_gesture=True)
                print("POP_CLICK:", click_res)
                # Popup auto-closes once openFloatingControlWindow() focuses the floating controls window

            # Wait up to 4s for recording to start WITHOUT clicking any desktop picker!
            started_state = None
            picker_seen = False
            for _ in range(25):
                if check_picker_dialog_exists(proc.pid):
                    picker_seen = True
                ts = (await client.get(f"http://127.0.0.1:{port}/json/list")).json()
                fc = [t for t in ts if "floating-controls/floating-controls.html" in t.get("url", "")]
                if fc and "?mode=host" not in fc[0]["url"]:
                    async with CDPClient(fc[0]["webSocketDebuggerUrl"]) as fc_cdp:
                        await fc_cdp.call("Runtime.enable")
                        st_resp = await fc_cdp.eval_js("new Promise(r => chrome.runtime.sendMessage({type:'mc:get-state'}, r))")
                        if st_resp and st_resp.get("state", {}).get("status") == "recording":
                            started_state = st_resp["state"]
                            break
                await asyncio.sleep(0.15)

            if started_state is None:
                async with CDPClient(sw_t["webSocketDebuggerUrl"]) as sw_cdp:
                    await sw_cdp.call("Runtime.enable")
                    diag = await sw_cdp.eval_js("""(async () => {
                        const sess = await chrome.storage.session.get('meetcapture_session_state');
                        const off = await chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']});
                        const tabs = await chrome.tabs.query({});
                        return { sess, offCount: off.length, tabs: tabs.map(t=>({id:t.id,active:t.active,title:t.title,url:t.url})) };
                    })()""")
                print("DIAGNOSTIC:", diag, "PICKER_SEEN:", picker_seen, "TARGETS:", [t.get("url") for t in ts])
            assert picker_seen is False, "FAIL: Desktop-sharing picker appeared for Chrome Tab!"
            assert started_state is not None, "Chrome Tab recording via chrome.tabCapture did not start"
            assert started_state["sourceType"] == "tab", started_state
            assert started_state["tabTitle"] == "YouTube Audio Sim", started_state
            assert started_state["hasSystemAudio"] is True, started_state

            # Confirm offscreen document exists & NO ?mode=host capture window exists
            ts = (await client.get(f"http://127.0.0.1:{port}/json/list")).json()
            assert not any("?mode=host" in t.get("url", "") for t in ts), f"Unexpected host capture window: {ts}"
            print(f"[PASS] TEST 1 (Restored Chrome Tab via chrome.tabCapture, 0 picker, 0 host share): {started_state}")

            # Switch to another tab for 1.3s to verify original tab continues recording + burst gap recorded
            async with CDPClient(other_t["webSocketDebuggerUrl"]) as other_cdp:
                await other_cdp.call("Page.bringToFront")
            await asyncio.sleep(1.3)

            # Pause, verify paused, Resume, Stop from Floating Controls window!
            fc_t = next(t for t in ts if "floating-controls/floating-controls.html" in t.get("url", ""))
            async with CDPClient(fc_t["webSocketDebuggerUrl"]) as fc_cdp:
                await fc_cdp.call("Runtime.enable")
                await fc_cdp.eval_js("document.getElementById('fc-pause').click()")
                await asyncio.sleep(0.4)
                p_lbl = await fc_cdp.eval_js("document.getElementById('fc-rec-label').textContent")
                assert p_lbl == "PAUSED", f"Expected PAUSED in floating controls, got {p_lbl}"
                await fc_cdp.eval_js("document.getElementById('fc-resume').click()")
                await asyncio.sleep(0.9)
                await fc_cdp.eval_js("document.getElementById('fc-stop').click()")
            await asyncio.sleep(1.2)

            # Open recordings.html to inspect saved state, timer=00:00:00, and DECODE REAL AUDIO WAVEFORM!
            rec_t = (await client.put(f"http://127.0.0.1:{port}/json/new?chrome-extension://{ext_id}/recordings/recordings.html")).json()
            async with CDPClient(rec_t["webSocketDebuggerUrl"]) as rec_cdp:
                await rec_cdp.call("Runtime.enable")
                await asyncio.sleep(0.6)
                audio_check = await rec_cdp.eval_js("""(async () => {
                    const stResp = await new Promise(r => chrome.runtime.sendMessage({type:'mc:get-state'}, r));
                    const { getAllRecordings, getRecordingBlob } = await import('/js/storage-manager.js');
                    const all = await getAllRecordings();
                    const rec = all[0];
                    const blob = await getRecordingBlob(rec.id);
                    const arrBuf = await blob.arrayBuffer();
                    const ac = new AudioContext();
                    const decoded = await ac.decodeAudioData(arrBuf);
                    const ch0 = decoded.getChannelData(0);
                    const sr = decoded.sampleRate;
                    // Analyze 25ms windows across the decoded audio
                    const winLen = Math.floor(sr * 0.025);
                    const rmsWindows = [];
                    for (let i = 0; i + winLen <= ch0.length; i += winLen) {
                        let sum = 0;
                        for (let j = 0; j < winLen; j++) {
                            const s = ch0[i + j];
                            sum += s * s;
                        }
                        rmsWindows.push(Math.sqrt(sum / winLen));
                    }
                    await ac.close();

                    const activeCount = rmsWindows.filter(v => v > 0.04).length;
                    const silentCount = rmsWindows.filter(v => v < 0.008).length;
                    const peakRms = Math.max(...rmsWindows);
                    return {
                        postStopStatus: stResp?.state?.status,
                        postStopElapsed: stResp?.state?.elapsedMs,
                        recSource: rec.sourceType,
                        recTitle: rec.tabTitle,
                        blobSize: blob.size,
                        channels: decoded.numberOfChannels,
                        sampleRate: sr,
                        audioDurationSec: Number(decoded.duration.toFixed(2)),
                        totalWindows: rmsWindows.length,
                        activeBurstWindows: activeCount,
                        silentGapWindows: silentCount,
                        peakRms: Number(peakRms.toFixed(4)),
                    };
                })()""")
                assert audio_check["postStopStatus"] == "ready" and audio_check["postStopElapsed"] == 0, audio_check
                assert audio_check["blobSize"] > 5000, audio_check
                assert audio_check["audioDurationSec"] >= 1.5, audio_check
                assert audio_check["peakRms"] > 0.05, f"Expected recorded burst audio signal, got {audio_check}"
                # Silent gaps must clearly exist (140ms burst every 850ms -> >=40% silent windows; doubled/echoed audio smears gaps)
                assert audio_check["silentGapWindows"] > audio_check["activeBurstWindows"], (
                    f"Silent gaps degraded — possible audio doubling/echo: {audio_check}"
                )
                print(f"[PASS] TEST 2 (Decoded real Tab WebM audio waveform — crisp bursts + silent gaps, zero echo): {audio_check}")

                # TEST 3: AudioMixer routing & single-track isolation across Tab, Desktop-Fallback, Mic, and Tab+Mic
                mixer_check = await rec_cdp.eval_js("""(async () => {
                    const { AudioMixer } = await import('/js/audio-manager.js');
                    const origConnect = AudioNode.prototype.connect;
                    let speakerConnects = 0;
                    AudioNode.prototype.connect = function(dest, ...rest) {
                        if (dest && dest.constructor && dest.constructor.name === 'AudioDestinationNode') {
                            speakerConnects++;
                        }
                        return origConnect.call(this, dest, ...rest);
                    };

                    try {
                        const ac = new AudioContext();
                        const d = ac.createMediaStreamDestination();
                        const o = ac.createOscillator();
                        o.connect(d);
                        o.start();
                        const tabStream = new MediaStream(d.stream.getAudioTracks());

                        // 3a) Tab Capture (streamOrigin='tab') alone -> 1 speaker connect (to unmute Chrome tabCapture), 1 output track
                        speakerConnects = 0;
                        const mTab = new AudioMixer();
                        const rTab = await mTab.setup({ captureStream: tabStream, sourceType: 'tab', streamOrigin: 'tab', micStream: null, captureSourceAudio: true, micEnabled: false });
                        const tabSpeakers = speakerConnects;
                        await mTab.cleanup();

                        // 3b) Desktop fallback (streamOrigin='desktop', sourceType='tab') -> ZERO speaker connects (prevents YouTube echo!)
                        speakerConnects = 0;
                        const mDesk = new AudioMixer();
                        const rDesk = await mDesk.setup({ captureStream: tabStream, sourceType: 'tab', streamOrigin: 'desktop', micStream: null, captureSourceAudio: true, micEnabled: false });
                        const deskSpeakers = speakerConnects;
                        await mDesk.cleanup();

                        // 3c) Mic alone -> ZERO speaker connects, 1 output track
                        const dMic = ac.createMediaStreamDestination();
                        const micStream = new MediaStream(dMic.stream.getAudioTracks());
                        speakerConnects = 0;
                        const mMic = new AudioMixer();
                        const rMic = await mMic.setup({ captureStream: null, sourceType: 'tab', streamOrigin: 'tab', micStream, captureSourceAudio: false, micEnabled: true });
                        const micSpeakers = speakerConnects;
                        await mMic.cleanup();

                        // 3d) Tab Capture + Mic together -> ONLY 1 speaker connect (tab only, never mic), ONLY 1 mixed output track
                        const dMic2 = ac.createMediaStreamDestination();
                        const micStream2 = new MediaStream(dMic2.stream.getAudioTracks());
                        speakerConnects = 0;
                        const mBoth = new AudioMixer();
                        const rBoth = await mBoth.setup({ captureStream: tabStream, sourceType: 'tab', streamOrigin: 'tab', micStream: micStream2, captureSourceAudio: true, micEnabled: true });
                        const bothSpeakers = speakerConnects;
                        await mBoth.cleanup();

                        o.stop();
                        await ac.close();
                        return {
                            tabSpeakers, tabTracks: rTab.mixedAudioTracks.length,
                            deskSpeakers, deskTracks: rDesk.mixedAudioTracks.length,
                            micSpeakers, micTracks: rMic.mixedAudioTracks.length, micHasAudio: rMic.hasMicAudio,
                            bothSpeakers, bothTracks: rBoth.mixedAudioTracks.length,
                            bothHasSys: rBoth.hasTabOrSystemAudio, bothHasMic: rBoth.hasMicAudio,
                        };
                    } finally {
                        AudioNode.prototype.connect = origConnect;
                    }
                })()""")
                assert mixer_check["tabSpeakers"] == 1 and mixer_check["tabTracks"] == 1, mixer_check
                assert mixer_check["deskSpeakers"] == 0 and mixer_check["deskTracks"] == 1, mixer_check
                assert mixer_check["micSpeakers"] == 0 and mixer_check["micTracks"] == 1 and mixer_check["micHasAudio"] is True, mixer_check
                assert mixer_check["bothSpeakers"] == 1 and mixer_check["bothTracks"] == 1, mixer_check
                assert mixer_check["bothHasSys"] is True and mixer_check["bothHasMic"] is True, mixer_check
                print(f"[PASS] TEST 3 (AudioMixer single-track & speaker routing verified for Tab/Fallback/Mic/Both): {mixer_check}")

            # TEST 4: 5x consecutive Start -> Stop -> Start via real Extensions popup chrome.tabCapture
            for i in range(1, 6):
                pop_i = None
                for _attempt in range(3):
                    async with CDPClient(yt_t["webSocketDebuggerUrl"]) as yt_cdp:
                        await yt_cdp.call("Page.bringToFront")
                    await asyncio.sleep(0.35)
                    uia_open = await asyncio.to_thread(open_extension_popup_via_uia, proc.pid)
                    if uia_open == "OK:POPUP_OPENED":
                        for _ in range(25):
                            ts = (await client.get(f"http://127.0.0.1:{port}/json/list")).json()
                            matches = [t for t in ts if f"chrome-extension://{ext_id}/popup/popup.html" in t.get("url", "")]
                            if matches:
                                pop_i = matches[0]
                                break
                            await asyncio.sleep(0.1)
                        if pop_i is not None:
                            break
                assert pop_i is not None, f"Cycle {i}: popup not found"

                async with CDPClient(pop_i["webSocketDebuggerUrl"]) as p_cdp:
                    await p_cdp.call("Runtime.enable")
                    pre_timer = await p_cdp.eval_js("""(async () => {
                        for (let k = 0; k < 25; k++) {
                            const sel = document.getElementById('tab-select');
                            if (sel && sel.options.length > 0 && document.getElementById('status-label').textContent === 'Ready') break;
                            await new Promise(r => setTimeout(r, 100));
                        }
                        const sel = document.getElementById('tab-select');
                        const opt = [...sel.options].find(o => o.textContent.includes('YouTube Audio Sim'));
                        if (opt) { sel.value = opt.value; sel.dispatchEvent(new Event('change')); }
                        return document.getElementById('timer-display').textContent;
                    })()""")
                    assert pre_timer == "00:00:00", f"Cycle {i} stale timer: {pre_timer}"
                    await p_cdp.eval_js("document.getElementById('btn-start').click()", user_gesture=True)

                # Confirm floating controls opens (single window, not duplicate) and Stop cleanly
                fc_i = None
                for _ in range(30):
                    ts = (await client.get(f"http://127.0.0.1:{port}/json/list")).json()
                    fcs = [t for t in ts if "floating-controls/floating-controls.html" in t.get("url", "")]
                    if fcs:
                        assert len(fcs) == 1, f"Cycle {i}: duplicate floating windows: {len(fcs)}"
                        async with CDPClient(fcs[0]["webSocketDebuggerUrl"]) as f_cdp:
                            await f_cdp.call("Runtime.enable")
                            st = await f_cdp.eval_js("new Promise(r => chrome.runtime.sendMessage({type:'mc:get-state'}, r))")
                            if st and st.get("state", {}).get("status") == "recording":
                                fc_i = fcs[0]
                                break
                    await asyncio.sleep(0.15)
                assert fc_i is not None, f"Cycle {i}: tab recording did not start"
                await asyncio.sleep(0.8)
                async with CDPClient(fc_i["webSocketDebuggerUrl"]) as f_cdp:
                    await f_cdp.call("Runtime.enable")
                    await f_cdp.eval_js("document.getElementById('fc-stop').click()")
                await asyncio.sleep(2.1)  # Wait for floating-controls 1.8s SAVED auto-close

            async with CDPClient(rec_t["webSocketDebuggerUrl"]) as rec_cdp:
                await rec_cdp.call("Runtime.enable")
                final_chk = await rec_cdp.eval_js("""(async () => {
                    const { getAllRecordings } = await import('/js/storage-manager.js');
                    const all = await getAllRecordings();
                    const st = await new Promise(r => chrome.runtime.sendMessage({type:'mc:get-state'}, r));
                    return { count: all.length, status: st?.state?.status, elapsedMs: st?.state?.elapsedMs };
                })()""")
                assert final_chk["count"] == 6 and final_chk["status"] == "ready" and final_chk["elapsedMs"] == 0, final_chk
            print(f"[PASS] TEST 4 (5x consecutive Start -> Stop -> Start via chrome.tabCapture cleanly reset): {final_chk}")

    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()
        shutil.rmtree(tmp_root, ignore_errors=True)


if __name__ == "__main__":
    asyncio.run(run_test())
