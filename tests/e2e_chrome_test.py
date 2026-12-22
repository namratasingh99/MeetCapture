"""
Real-Chrome End-to-End Test Suite for MeetCapture Chrome Extension.
Launches Google Chrome with the unpacked MeetCapture extension, drives pages via CDP,
and verifies service worker, UI pages, settings persistence, offscreen recording,
AudioContext mixing, Pause/Resume/Stop, IndexedDB chunk storage, WebM preview,
Chrome Downloads export, and persistence across Chrome restart.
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
        return await asyncio.wait_for(fut, timeout=15.0)

    async def eval_js(self, expr: str):
        res = await self.call(
            "Runtime.evaluate",
            {
                "expression": expr,
                "awaitPromise": True,
                "returnByValue": True,
            },
        )
        if "exceptionDetails" in res:
            details = res["exceptionDetails"]
            raise RuntimeError(f"JS Exception: {json.dumps(details)}")
        return res.get("result", {}).get("value")


def launch_chrome(user_dir: Path, port: int, download_dir: Path):
    prefs_dir = user_dir / "Default"
    prefs_dir.mkdir(parents=True, exist_ok=True)
    prefs = {
        "download": {
            "default_directory": str(download_dir),
            "prompt_for_download": False,
        }
    }
    (prefs_dir / "Preferences").write_text(json.dumps(prefs), encoding="utf-8")

    args = [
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
        "--headless=new",
        "about:blank",
    ]
    return subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE)


async def wait_for_targets(port: int, timeout_s: float = 15.0):
    deadline = time.time() + timeout_s
    async with httpx.AsyncClient(trust_env=False) as client:
        browser_ws = None
        while time.time() < deadline:
            try:
                rv = await client.get(f"http://127.0.0.1:{port}/json/version", timeout=1.5)
                if rv.status_code == 200:
                    browser_ws = rv.json().get("webSocketDebuggerUrl")
                    if browser_ws:
                        break
            except Exception:
                pass
            await asyncio.sleep(0.3)
        if not browser_ws:
            raise TimeoutError("Timed out waiting for Chrome CDP /json/version.")

        async with CDPClient(browser_ws) as bcdp:
            load_res = await bcdp.call("Extensions.loadUnpacked", {"path": str(ROOT)})
            ext_id = load_res.get("id")
            if not ext_id:
                raise RuntimeError(f"Extensions.loadUnpacked failed: {load_res}")

        while time.time() < deadline:
            r = await client.get(f"http://127.0.0.1:{port}/json/list", timeout=1.5)
            if r.status_code == 200:
                targets = r.json()
                sw = [t for t in targets if f"chrome-extension://{ext_id}/background/service-worker.js" in t.get("url", "")]
                if sw:
                    return targets, sw[0]
            await asyncio.sleep(0.3)
    raise TimeoutError("Timed out waiting for MeetCapture service worker target in Chrome.")


async def open_page_target(port: int, url: str):
    async with httpx.AsyncClient(trust_env=False) as client:
        r = await client.put(f"http://127.0.0.1:{port}/json/new?{url}", timeout=5.0)
        r.raise_for_status()
        return r.json()


async def run_e2e():
    assert Path(CHROME_PATH).exists(), f"Chrome not found at {CHROME_PATH}"
    tmp_root = Path(tempfile.mkdtemp(prefix="mc_e2e_"))
    user_dir = tmp_root / "profile"
    download_dir = tmp_root / "downloads"
    download_dir.mkdir(parents=True, exist_ok=True)

    port = 9345
    proc = launch_chrome(user_dir, port, download_dir)
    created_recording_id = None

    try:
        targets, sw_target = await wait_for_targets(port)
        sw_url = sw_target["url"]
        ext_id = sw_url.split("/")[2]
        print(f"[PASS] Extension loaded in Chrome. ID={ext_id}")

        # 1. Verify Service Worker state & Offscreen Document creation
        async with CDPClient(sw_target["webSocketDebuggerUrl"]) as sw_cdp:
            await sw_cdp.call("Runtime.enable")
            sw_check = await sw_cdp.eval_js(
                """(async () => {
                    await chrome.offscreen.createDocument({
                        url: 'offscreen/offscreen.html',
                        reasons: ['USER_MEDIA', 'DISPLAY_MEDIA'],
                        justification: 'E2E test offscreen verification'
                    });
                    const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
                    const ping = await new Promise(resolve => {
                        chrome.runtime.sendMessage({ type: 'mc:offscreen-ping' }, resolve);
                    });
                    await chrome.offscreen.closeDocument();
                    return { offscreenCount: contexts.length, pingOk: Boolean(ping && ping.ok) };
                })()"""
            )
            assert sw_check["offscreenCount"] == 1, sw_check
            assert sw_check["pingOk"] is True, sw_check
            print(f"[PASS] Service worker + Offscreen document lifecycle verified: {sw_check}")

        # 2. Verify all 5 UI pages load cleanly without console errors
        for page_rel in [
            "popup/popup.html",
            "dashboard/dashboard.html",
            "recordings/recordings.html",
            "settings/settings.html",
            "floating-controls/floating-controls.html",
        ]:
            t = await open_page_target(port, f"chrome-extension://{ext_id}/{page_rel}")
            async with CDPClient(t["webSocketDebuggerUrl"]) as cdp:
                await cdp.call("Runtime.enable")
                await cdp.call("Page.enable")
                await asyncio.sleep(0.7)
                exceptions = [e for e in cdp._events if e.get("method") == "Runtime.exceptionThrown"]
                assert not exceptions, f"Uncaught JS exception in {page_rel}: {exceptions}"
                title = await cdp.eval_js("document.title")
                assert "MeetCapture" in title, f"Unexpected title on {page_rel}: {title}"
            print(f"[PASS] UI page loaded cleanly: {page_rel}")

        # 3. Test Settings persistence in settings/settings.html
        st_target = await open_page_target(port, f"chrome-extension://{ext_id}/settings/settings.html")
        async with CDPClient(st_target["webSocketDebuggerUrl"]) as cdp:
            await cdp.call("Runtime.enable")
            await asyncio.sleep(0.6)
            await cdp.eval_js("""(() => {
                const q = document.getElementById('s-quality');
                q.value = '720p';
                q.dispatchEvent(new Event('change'));
                const fps = document.getElementById('s-fps');
                fps.value = '60';
                fps.dispatchEvent(new Event('change'));
                const sa = document.getElementById('s-save-as');
                sa.checked = false;
                sa.dispatchEvent(new Event('change'));
            })()""")
            await asyncio.sleep(0.5)
            await cdp.call("Page.reload")
            await asyncio.sleep(0.7)
            persisted = await cdp.eval_js("""(() => ({
                quality: document.getElementById('s-quality').value,
                fps: document.getElementById('s-fps').value,
                saveAs: document.getElementById('s-save-as').checked,
                codecCount: document.querySelectorAll('#codec-pills .codec-pill.supported').length
            }))()""")
            assert persisted["quality"] == "720p", persisted
            assert persisted["fps"] == "60", persisted
            assert persisted["saveAs"] is False, persisted
            assert persisted["codecCount"] >= 1, "Expected at least 1 supported WebM codec"
            print(f"[PASS] Settings persisted & codecs detected: {persisted}")

        # 4. Test real Offscreen Document creation, AudioMixer + MediaRecorder + Pause/Resume/Stop + IndexedDB chunks
        dash_target = await open_page_target(port, f"chrome-extension://{ext_id}/dashboard/dashboard.html")
        async with CDPClient(dash_target["webSocketDebuggerUrl"]) as cdp:
            await cdp.call("Runtime.enable")
            await asyncio.sleep(0.6)

            # Test Google Meet detection helper & MediaRecorder + AudioMixer + IndexedDB chunk flow
            rec_result = await cdp.eval_js("""(async () => {
                const { AudioMixer } = await import('/js/audio-manager.js');
                const { saveChunk, createRecordingSession, finalizeRecording, getRecordingBlob, getRecording } = await import('/js/storage-manager.js');
                const { resolveMimeType, buildFilename } = await import('/js/constants.js');
                const { isGoogleMeetUrl, isActiveGoogleMeetCall } = await import('/js/tab-manager.js');

                if (!isGoogleMeetUrl('https://meet.google.com/abc-defg-hij')) {
                    throw new Error('Meet URL detection failed');
                }
                if (!isActiveGoogleMeetCall('https://meet.google.com/abc-defg-hij')) {
                    throw new Error('Active Meet call detection failed');
                }

                // Create canvas + WebAudio synthetic streams (simulating tab/screen + mic)
                const canvas = document.createElement('canvas');
                canvas.width = 640;
                canvas.height = 360;
                document.body.appendChild(canvas);
                const ctx2d = canvas.getContext('2d');
                let frame = 0;
                const drawFrame = () => {
                    frame++;
                    ctx2d.fillStyle = frame % 2 === 0 ? '#7768FF' : '#20C997';
                    ctx2d.fillRect(0, 0, 640, 360);
                    ctx2d.fillStyle = '#FFFFFF';
                    ctx2d.font = '28px sans-serif';
                    ctx2d.fillText('MeetCapture E2E ' + frame, 40, 180);
                };
                drawFrame();
                const drawTimer = setInterval(drawFrame, 50);

                const videoStream = canvas.captureStream(30);
                const audioCtx = new AudioContext();
                if (audioCtx.state === 'suspended') {
                    await audioCtx.resume();
                }
                const osc1 = audioCtx.createOscillator();
                osc1.frequency.value = 440;
                const dest1 = audioCtx.createMediaStreamDestination();
                osc1.connect(dest1);
                osc1.start();

                const osc2 = audioCtx.createOscillator();
                osc2.frequency.value = 660;
                const dest2 = audioCtx.createMediaStreamDestination();
                osc2.connect(dest2);
                osc2.start();

                const fakeCaptureStream = new MediaStream([
                    videoStream.getVideoTracks()[0],
                    dest1.stream.getAudioTracks()[0],
                ]);
                const fakeMicStream = dest2.stream;

                const mixer = new AudioMixer();
                const mix = await mixer.setup({
                    captureStream: fakeCaptureStream,
                    sourceType: 'tab',
                    micStream: fakeMicStream,
                    captureSourceAudio: true,
                    micEnabled: true,
                });
                if (!mix.hasMicAudio || !mix.hasTabOrSystemAudio || mix.mixedAudioTracks.length !== 1) {
                    throw new Error('AudioMixer failed to combine mic and tab audio');
                }

                const combined = new MediaStream([
                    ...fakeCaptureStream.getVideoTracks(),
                    ...mix.mixedAudioTracks,
                ]);
                const mimeType = resolveMimeType('auto') || 'video/webm';
                const recId = 'rec_e2e_' + Date.now();
                const filename = buildFilename({ sourceType: 'tab', isGoogleMeet: true });

                await createRecordingSession({
                    id: recId,
                    filename,
                    title: 'E2E Meet Test',
                    sourceType: 'tab',
                    sourceLabel: 'Chrome Tab',
                    isGoogleMeet: true,
                    mimeType,
                    hasMicAudio: true,
                    hasSystemAudio: true,
                    quality: '720p',
                    frameRate: 30,
                });

                const mr = new MediaRecorder(combined, { mimeType });
                let idx = 0;
                let totalBytes = 0;
                let q = Promise.resolve();
                mr.ondataavailable = (e) => {
                    if (e.data && e.data.size > 0) {
                        const cIdx = idx++;
                        const blob = e.data;
                        totalBytes += blob.size;
                        q = q.then(() => saveChunk(recId, cIdx, blob));
                    }
                };

                mr.start(400);
                await new Promise(r => setTimeout(r, 1100));
                mr.pause();
                const pausedState = mr.state;
                await new Promise(r => setTimeout(r, 400));
                mr.resume();
                const resumedState = mr.state;
                await new Promise(r => setTimeout(r, 1000));

                await new Promise(r => {
                    mr.addEventListener('stop', r, { once: true });
                    mr.stop();
                });
                await q;

                clearInterval(drawTimer);
                osc1.stop();
                osc2.stop();
                await audioCtx.close();
                await mixer.cleanup();
                combined.getTracks().forEach(t => t.stop());

                await finalizeRecording(recId, {
                    durationMs: 2100,
                    sizeBytes: totalBytes,
                    chunkCount: idx,
                    mimeType,
                    hasMicAudio: true,
                    hasSystemAudio: true,
                    status: 'saved',
                });

                const savedMeta = await getRecording(recId);
                const assembled = await getRecordingBlob(recId);

                return {
                    recId,
                    filename,
                    pausedState,
                    resumedState,
                    chunkCount: idx,
                    savedBytes: savedMeta.sizeBytes,
                    blobSize: assembled.size,
                };
            })()""")

            created_recording_id = rec_result["recId"]
            assert rec_result["pausedState"] == "paused"
            assert rec_result["resumedState"] == "recording"
            assert rec_result["chunkCount"] >= 2
            assert rec_result["blobSize"] > 1000
            print(f"[PASS] Recording + AudioMixer + Pause/Resume + IndexedDB chunks: {rec_result}")

            # Verify chrome.offscreen.createDocument works cleanly from background
            offscreen_ok = await cdp.eval_js("""(async () => {
                const resp = await new Promise(resolve => {
                    chrome.runtime.sendMessage({ type: 'mc:get-state' }, resolve);
                });
                return resp && resp.ok && resp.state.status === 'ready';
            })()""")
            assert offscreen_ok is True
            print("[PASS] Background service worker messaging verified")

        # 5. Open Recordings Library, verify preview & Chrome download
        rec_target = await open_page_target(
            port, f"chrome-extension://{ext_id}/recordings/recordings.html?id={created_recording_id}"
        )
        async with CDPClient(rec_target["webSocketDebuggerUrl"]) as cdp:
            await cdp.call("Runtime.enable")
            await asyncio.sleep(1.2)
            preview_info = await cdp.eval_js("""(async () => {
                const v = document.getElementById('preview-video');
                const cards = document.querySelectorAll('.rec-card').length;
                // Wait briefly for video metadata
                for (let i = 0; i < 20; i++) {
                    if (v.readyState >= 1) break;
                    await new Promise(r => setTimeout(r, 150));
                }
                return {
                    cards,
                    hasSrc: Boolean(v.src),
                    readyState: v.readyState,
                    videoWidth: v.videoWidth,
                    videoHeight: v.videoHeight,
                };
            })()""")
            assert preview_info["cards"] == 1, preview_info
            assert preview_info["hasSrc"] is True, preview_info
            assert preview_info["readyState"] >= 1, preview_info
            assert preview_info["videoWidth"] == 640, preview_info
            print(f"[PASS] Recordings History & HTML5 WebM preview verified: {preview_info}")

            # Trigger actual Chrome Download
            dl_res = await cdp.eval_js("""(async () => {
                const { downloadRecording } = await import('/js/download-manager.js');
                return await downloadRecording(new URLSearchParams(location.search).get('id'), { saveAs: false });
            })()""")
            print(f"[PASS] Chrome Downloads API exported WebM: {dl_res}")

        downloaded_files = list(download_dir.glob("*.webm"))
        assert len(downloaded_files) == 1 and downloaded_files[0].stat().st_size > 1000, (
            f"Expected downloaded .webm file in {download_dir}, got {downloaded_files}"
        )
        print(f"[PASS] Verified downloaded file on disk: {downloaded_files[0].name} ({downloaded_files[0].stat().st_size} bytes)")

        # 6. Restart Chrome and verify IndexedDB + chrome.storage.local persist!
        proc.terminate()
        proc.wait(timeout=5)
        await asyncio.sleep(0.5)

        port2 = 9346
        proc = launch_chrome(user_dir, port2, download_dir)
        targets2, sw_target2 = await wait_for_targets(port2)
        ext_id2 = sw_target2["url"].split("/")[2]
        rec_target2 = await open_page_target(port2, f"chrome-extension://{ext_id2}/recordings/recordings.html")
        async with CDPClient(rec_target2["webSocketDebuggerUrl"]) as cdp:
            await cdp.call("Runtime.enable")
            await asyncio.sleep(1.0)
            persisted_cards = await cdp.eval_js("document.querySelectorAll('.rec-card').length")
            assert persisted_cards == 1, f"Expected 1 persisted recording after restart, got {persisted_cards}"
        print("[PASS] Recordings remained available after restarting Chrome!")

        # 7. Test crash recovery, error reset, Meet URL detection, and recording deletion
        dash_target2 = await open_page_target(port2, f"chrome-extension://{ext_id2}/dashboard/dashboard.html")
        async with CDPClient(dash_target2["webSocketDebuggerUrl"]) as cdp:
            await cdp.call("Runtime.enable")
            await asyncio.sleep(0.5)
            extra_res = await cdp.eval_js("""(async () => {
                const { createRecordingSession, saveChunk, recoverInterruptedRecordings, getRecording, deleteRecording, getAllRecordings, formatStorageError } = await import('/js/storage-manager.js');
                const { isTabCapturable } = await import('/js/tab-manager.js');

                if (isTabCapturable('chrome://settings') !== false) {
                    throw new Error('Restricted URL check failed');
                }
                if (!/disk space|quota/i.test(formatStorageError({ name: 'QuotaExceededError' }))) {
                    throw new Error('Quota error formatting failed');
                }

                // Simulate crash-interrupted recording with 1 saved chunk
                const crashId = 'rec_crash_' + Date.now();
                await createRecordingSession({
                    id: crashId,
                    filename: 'CrashTest.webm',
                    sourceType: 'screen',
                    mimeType: 'video/webm'
                });
                await saveChunk(crashId, 0, new Blob(['abc'], { type: 'video/webm' }));
                const recovered = await recoverInterruptedRecordings();
                const afterCrash = await getRecording(crashId);
                if (!afterCrash || afterCrash.status !== 'saved' || !afterCrash.recoveredFromCrash) {
                    throw new Error('Crash recovery failed');
                }

                // Clean up all test recordings and verify empty state
                const all = await getAllRecordings();
                for (const r of all) {
                    await deleteRecording(r.id);
                }
                const remaining = await getAllRecordings();
                return { recoveredCount: recovered.length, remainingCount: remaining.length };
            })()""")
            assert extra_res["recoveredCount"] >= 1, extra_res
            assert extra_res["remainingCount"] == 0, extra_res
            print(f"[PASS] Crash recovery, restricted URL guard, quota error handling & delete verified: {extra_res}")

        # 8. Test Google Meet Camera Bubble on https://meet.google.com/abc-defg-hij (mocked via CDP Fetch)
        import base64
        meet_tab = await open_page_target(port2, "about:blank")
        async with CDPClient(meet_tab["webSocketDebuggerUrl"]) as meet_cdp:
            await meet_cdp.call("Runtime.enable")
            await meet_cdp.call("Page.enable")
            await meet_cdp.call("Fetch.enable", {"patterns": [{"urlPattern": "https://meet.google.com/*"}]})
            await meet_cdp.call("Page.navigate", {"url": "https://meet.google.com/abc-defg-hij"}) if False else None

            async def serve_mock_meet():
                html = """<!DOCTYPE html><html><head><title>Meet - abc-defg-hij</title></head>
                <body style="margin:0;background:#202124;color:#fff;">
                  <div id="meet-stage" style="padding:24px;">
                    <button id="meet-own-btn">Meet Mic</button>
                  </div>
                </body></html>"""
                b64 = base64.b64encode(html.encode("utf-8")).decode("ascii")
                while True:
                    for ev in list(meet_cdp._events):
                        if ev.get("method") == "Fetch.requestPaused":
                            meet_cdp._events.remove(ev)
                            req_id = ev["params"]["requestId"]
                            await meet_cdp.call(
                                "Fetch.fulfillRequest",
                                {
                                    "requestId": req_id,
                                    "responseCode": 200,
                                    "responseHeaders": [{"name": "Content-Type", "value": "text/html"}],
                                    "body": b64,
                                },
                            )
                            return
                    await asyncio.sleep(0.05)

            nav_task = asyncio.create_task(
                meet_cdp.call("Page.navigate", {"url": "https://meet.google.com/abc-defg-hij"})
            )
            await serve_mock_meet()
            await nav_task
            await meet_cdp.call("Fetch.disable")
            await asyncio.sleep(0.8)

            # Enable Camera Bubble via extension Popup
            pop_target = await open_page_target(port2, f"chrome-extension://{ext_id2}/popup/popup.html")
            async with CDPClient(pop_target["webSocketDebuggerUrl"]) as pop_cdp:
                await pop_cdp.call("Runtime.enable")
                await asyncio.sleep(0.5)
                meet_detected = await pop_cdp.eval_js("""(() => ({
                    bannerVisible: !document.getElementById('meet-banner').classList.contains('hidden'),
                    bubbleChecked: document.getElementById('toggle-camera-bubble').checked
                }))()""")
                assert meet_detected["bannerVisible"] is True, meet_detected

                await pop_cdp.eval_js("""(() => {
                    const cb = document.getElementById('toggle-camera-bubble');
                    cb.checked = true;
                    cb.dispatchEvent(new Event('change'));
                })()""")
                await asyncio.sleep(0.8)

            # Verify camera permission explanation card appears, click Allow Camera, and verify live circular bubble
            bubble_info = await meet_cdp.eval_js("""(async () => {
                const host = document.getElementById('meetcapture-camera-bubble-root');
                if (!host || !host.shadowRoot) return { found: false };
                const s = host.shadowRoot;
                const permCard = s.getElementById('mc-perm-card');
                const permVisibleBefore = !permCard.classList.contains('mc-hidden');
                const permDesc = s.getElementById('mc-perm-desc').textContent;
                if (permVisibleBefore) {
                    s.getElementById('mc-btn-allow').click();
                }

                const wrap = s.getElementById('mc-wrap');
                const bubble = s.getElementById('mc-bubble');
                const video = s.getElementById('mc-video');
                for (let i = 0; i < 25; i++) {
                    if (!bubble.classList.contains('mc-hidden') && video.readyState >= 2 && video.videoWidth > 0) break;
                    await new Promise(r => setTimeout(r, 150));
                }
                const rect = bubble.getBoundingClientRect();
                const cs = getComputedStyle(wrap);
                return {
                    found: true,
                    permVisibleBefore,
                    permDescHasLocal: /local/i.test(permDesc),
                    hidden: bubble.classList.contains('mc-hidden'),
                    readyState: video.readyState,
                    videoWidth: video.videoWidth,
                    videoHeight: video.videoHeight,
                    borderRadius: getComputedStyle(bubble).borderRadius,
                    left: parseInt(cs.left, 10),
                    bottom: parseInt(cs.bottom, 10),
                    width: Math.round(rect.width),
                    height: Math.round(rect.height),
                    meetBtnIntact: document.getElementById('meet-own-btn')?.textContent === 'Meet Mic'
                };
            })()""")
            assert bubble_info["found"] is True, bubble_info
            assert bubble_info["permDescHasLocal"] is True, bubble_info
            assert bubble_info["hidden"] is False, bubble_info
            assert bubble_info["videoWidth"] > 0 and bubble_info["readyState"] >= 2, bubble_info
            assert bubble_info["borderRadius"] == "50%", bubble_info
            assert bubble_info["meetBtnIntact"] is True, bubble_info
            print(f"[PASS] Google Meet circular live camera bubble verified: {bubble_info}")

            # Test dragging + Hide releases camera stream + Disable hides bubble
            drag_hide_info = await meet_cdp.eval_js("""(async () => {
                const s = document.getElementById('meetcapture-camera-bubble-root').shadowRoot;
                const wrap = s.getElementById('mc-wrap');
                const beforeLeft = parseInt(getComputedStyle(wrap).left, 10);
                wrap.dispatchEvent(new PointerEvent('pointerdown', { clientX: 80, clientY: 500, pointerId: 1, bubbles: true }));
                wrap.dispatchEvent(new PointerEvent('pointermove', { clientX: 160, clientY: 460, pointerId: 1, bubbles: true }));
                wrap.dispatchEvent(new PointerEvent('pointerup', { clientX: 160, clientY: 460, pointerId: 1, bubbles: true }));
                const afterLeft = parseInt(getComputedStyle(wrap).left, 10);

                // Click Hide and check video.srcObject is released
                s.getElementById('mc-btn-hide').click();
                await new Promise(r => setTimeout(r, 200));
                const hiddenHasStream = Boolean(s.getElementById('mc-video').srcObject);
                const chipVisible = !s.getElementById('mc-chip').classList.contains('mc-hidden');

                // Click Show and confirm live stream restores
                s.getElementById('mc-btn-show').click();
                await new Promise(r => setTimeout(r, 800));
                const restoredHasStream = Boolean(s.getElementById('mc-video').srcObject);

                // Click Off and confirm stream released & bubble hidden
                s.getElementById('mc-btn-off').click();
                await new Promise(r => setTimeout(r, 200));
                const offHasStream = Boolean(s.getElementById('mc-video').srcObject);
                const wrapHidden = wrap.classList.contains('mc-hidden');

                return { beforeLeft, afterLeft, hiddenHasStream, chipVisible, restoredHasStream, offHasStream, wrapHidden };
            })()""")
            assert drag_hide_info["afterLeft"] > drag_hide_info["beforeLeft"], drag_hide_info
            assert drag_hide_info["hiddenHasStream"] is False and drag_hide_info["chipVisible"] is True, drag_hide_info
            assert drag_hide_info["restoredHasStream"] is True, drag_hide_info
            assert drag_hide_info["offHasStream"] is False and drag_hide_info["wrapHidden"] is True, drag_hide_info
            print(f"[PASS] Camera bubble drag, hide/show stream release, and disable verified: {drag_hide_info}")

        # 9. Test Real Offscreen MeetCaptureRecorder + Floating Control Window (Pause/Resume/Stop) + Second Recording + Deleted Recording Notification Cleanup
        # Use dashboard page to verify initial ready state, start/pause/resume/stop through floating-controls.html, and test RECORDING_DELETED
        dash_t3 = await open_page_target(port2, f"chrome-extension://{ext_id2}/dashboard/dashboard.html")
        async with CDPClient(dash_t3["webSocketDebuggerUrl"]) as dash_cdp3:
            await dash_cdp3.call("Runtime.enable")
            await asyncio.sleep(0.4)
            # Create offscreen document & open floating-controls window via extension APIs available in extension page
            fc_win_info = await dash_cdp3.eval_js("""(async () => {
                // Ensure offscreen exists via chrome.offscreen (available in extension pages or via service worker)
                const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
                if (contexts.length === 0) {
                    await chrome.offscreen.createDocument({
                        url: 'offscreen/offscreen.html',
                        reasons: ['USER_MEDIA', 'DISPLAY_MEDIA'],
                        justification: 'E2E floating controls + offscreen recorder test'
                    });
                }
                return true;
            })()""")
            assert fc_win_info is True

        await asyncio.sleep(0.5)
        targets_off = httpx.get(f"http://127.0.0.1:{port2}/json/list", trust_env=False).json()
        off_t = [t for t in targets_off if "offscreen/offscreen.html" in t.get("url", "")][0]
        async with CDPClient(off_t["webSocketDebuggerUrl"]) as off_cdp:
            await off_cdp.call("Runtime.enable")
            await asyncio.sleep(0.3)
            # Install synthetic stream hook in offscreen, then send mc:offscreen-start from dashboard page
            async def start_synthetic_offscreen_recording(label):
                await off_cdp.eval_js("""(() => {
                    const canvas = document.createElement('canvas');
                    canvas.width = 320;
                    canvas.height = 180;
                    const ctx = canvas.getContext('2d');
                    let n = 0;
                    if (window.__e2eDrawTimer) clearInterval(window.__e2eDrawTimer);
                    window.__e2eDrawTimer = setInterval(() => {
                        n++;
                        ctx.fillStyle = n % 2 === 0 ? '#7768FF' : '#20C997';
                        ctx.fillRect(0, 0, 320, 180);
                    }, 50);
                    const vStream = canvas.captureStream(30);
                    if (!window.__origGUM) {
                        window.__origGUM = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
                    }
                    navigator.mediaDevices.getUserMedia = async (c) => {
                        if (c?.video?.mandatory?.chromeMediaSource) {
                            return vStream;
                        }
                        return window.__origGUM(c);
                    };
                })()""")

                async with CDPClient(dash_t3["webSocketDebuggerUrl"]) as d_cdp:
                    await d_cdp.call("Runtime.enable")
                    return await d_cdp.eval_js(f"""new Promise(resolve => {{
                        chrome.runtime.sendMessage({{
                            type: 'mc:offscreen-start',
                            payload: {{
                                streamId: 'synthetic_stream_{label}',
                                streamOrigin: 'tab',
                                canRequestAudioTrack: false,
                                sourceType: 'tab',
                                isGoogleMeet: true,
                                tabTitle: 'Google Meet - {label}',
                                tabUrl: 'https://meet.google.com/abc-defg-hij',
                                settings: {{
                                    videoQuality: '720p',
                                    frameRate: 30,
                                    videoFormat: 'vp8',
                                    micEnabled: false,
                                    tabAudioEnabled: false,
                                    systemAudioEnabled: false,
                                    filenamePattern: 'MeetCapture_{{source}}_{{date}}_{{time}}'
                                }}
                            }}
                        }}, resolve);
                    }})""")

            # Open floating controls window for recording #1
            async with CDPClient(dash_t3["webSocketDebuggerUrl"]) as dash_cdp3:
                await dash_cdp3.call("Runtime.enable")
                await dash_cdp3.eval_js("""chrome.windows.create({
                    url: chrome.runtime.getURL('floating-controls/floating-controls.html'),
                    type: 'popup',
                    width: 356,
                    height: 154,
                    focused: false
                })""")

            start1 = await start_synthetic_offscreen_recording("Run1")
            assert start1 and start1.get("ok") is True, start1
            await asyncio.sleep(1.3)

            targets_fc = httpx.get(f"http://127.0.0.1:{port2}/json/list", trust_env=False).json()
            fc_t = [t for t in targets_fc if "floating-controls/floating-controls.html" in t.get("url", "")][0]
            async with CDPClient(fc_t["webSocketDebuggerUrl"]) as fc_cdp:
                await fc_cdp.call("Runtime.enable")
                await asyncio.sleep(0.4)
                fc1 = await fc_cdp.eval_js("""(() => ({
                    recLabel: document.getElementById('fc-rec-label').textContent,
                    source: document.getElementById('fc-source').textContent,
                    timer: document.getElementById('fc-timer').textContent,
                    pauseVisible: !document.getElementById('fc-pause').classList.contains('hidden')
                }))()""")
                assert fc1["recLabel"] == "REC", fc1
                assert "Meet" in fc1["source"], fc1
                assert fc1["timer"] >= "00:00:01", fc1
                assert fc1["pauseVisible"] is True, fc1

                # Click Pause inside floating control window and verify actual offscreen MediaRecorder pauses!
                await fc_cdp.eval_js("document.getElementById('fc-pause').click()")
                await asyncio.sleep(0.4)
                fc_paused = await fc_cdp.eval_js("""(() => ({
                    recLabel: document.getElementById('fc-rec-label').textContent,
                    resumeVisible: !document.getElementById('fc-resume').classList.contains('hidden')
                }))()""")
                assert fc_paused["recLabel"] == "PAUSED" and fc_paused["resumeVisible"] is True, fc_paused

                async with CDPClient(dash_t3["webSocketDebuggerUrl"]) as d_check:
                    await d_check.call("Runtime.enable")
                    off_paused = await d_check.eval_js(
                        "new Promise(r => chrome.runtime.sendMessage({ type: 'mc:offscreen-get-status' }, r))"
                    )
                assert off_paused["state"]["status"] == "paused", off_paused

                # Click Resume inside floating control window and verify actual MediaRecorder resumes!
                await fc_cdp.eval_js("document.getElementById('fc-resume').click()")
                await asyncio.sleep(1.1)
                async with CDPClient(dash_t3["webSocketDebuggerUrl"]) as d_check:
                    await d_check.call("Runtime.enable")
                    off_resumed = await d_check.eval_js(
                        "new Promise(r => chrome.runtime.sendMessage({ type: 'mc:offscreen-get-status' }, r))"
                    )
                assert off_resumed["state"]["status"] == "recording", off_resumed

                # Click Stop Recording inside floating control window and verify saved + window closes!
                await fc_cdp.eval_js("document.getElementById('fc-stop').click()")
                await asyncio.sleep(0.8)
                fc_saved = await fc_cdp.eval_js("document.getElementById('fc-rec-label').textContent")
                assert fc_saved == "SAVED", fc_saved
                print(f"[PASS] Floating control window REC/Pause/Resume/Stop synchronized with offscreen MediaRecorder: {fc1}")

            await off_cdp.eval_js("clearInterval(window.__e2eDrawTimer)")
            await asyncio.sleep(2.1)
            targets_after_close = httpx.get(f"http://127.0.0.1:{port2}/json/list", trust_env=False).json()
            assert not any("floating-controls/floating-controls.html" in t.get("url", "") for t in targets_after_close), (
                "Floating control window did not auto-close after saving"
            )
            print("[PASS] Floating control window closed automatically after recording saved")

            # Verify Run 2 (starting another recording works cleanly) and RECORDING_DELETED clears saved state
            async with CDPClient(dash_t3["webSocketDebuggerUrl"]) as dash_cdp3:
                await dash_cdp3.call("Runtime.enable")
                await dash_cdp3.eval_js("""chrome.windows.create({
                    url: chrome.runtime.getURL('floating-controls/floating-controls.html'),
                    type: 'popup',
                    width: 356,
                    height: 154,
                    focused: false
                })""")
            start2 = await start_synthetic_offscreen_recording("Run2")
            assert start2 and start2.get("ok") is True, start2
            await asyncio.sleep(1.1)
            targets_fc2 = httpx.get(f"http://127.0.0.1:{port2}/json/list", trust_env=False).json()
            fc_t2 = [t for t in targets_fc2 if "floating-controls/floating-controls.html" in t.get("url", "")][0]
            async with CDPClient(fc_t2["webSocketDebuggerUrl"]) as fc_cdp2:
                await fc_cdp2.call("Runtime.enable")
                await asyncio.sleep(0.4)
                await fc_cdp2.eval_js("document.getElementById('fc-stop').click()")
                await asyncio.sleep(0.8)
            await off_cdp.eval_js("clearInterval(window.__e2eDrawTimer)")

            # Delete recordings & send RECORDING_DELETED, verify savedRecording cleared in background state
            async with CDPClient(dash_t3["webSocketDebuggerUrl"]) as dash_cdp3:
                await dash_cdp3.call("Runtime.enable")
                del_check = await dash_cdp3.eval_js("""(async () => {
                    const { getAllRecordings, deleteRecording } = await import('/js/storage-manager.js');
                    const all = await getAllRecordings();
                    for (const r of all) {
                        await deleteRecording(r.id);
                        await new Promise(res => chrome.runtime.sendMessage({ type: 'mc:recording-deleted', payload: { recordingId: r.id } }, res));
                    }
                    const st = await new Promise(res => chrome.runtime.sendMessage({ type: 'mc:get-state' }, res));
                    return { deletedCount: all.length, status: st.state.status, savedRec: st.state.savedRecording };
                })()""")
                assert del_check["deletedCount"] >= 2, del_check
                assert del_check["status"] == "ready" and del_check["savedRec"] is None, del_check
                print(f"[PASS] Second recording & deleted-recording notification/state cleanup verified: {del_check}")

        # Verify empty state UI in Recordings Library after deleting all recordings
        rec_empty_target = await open_page_target(port2, f"chrome-extension://{ext_id2}/recordings/recordings.html")
        async with CDPClient(rec_empty_target["webSocketDebuggerUrl"]) as cdp:
            await cdp.call("Runtime.enable")
            await asyncio.sleep(0.6)
            empty_visible = await cdp.eval_js(
                "!document.getElementById('empty-state').classList.contains('hidden')"
            )
            assert empty_visible is True
            print("[PASS] Recordings empty state verified after deletion")

    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()
        shutil.rmtree(tmp_root, ignore_errors=True)


if __name__ == "__main__":
    asyncio.run(run_e2e())
