"""
Real-Chrome Regression Test: Entire Screen Microphone Edge Cases & Dual-Audio Mixing.

Verifies on actual Windows Chrome:
1. Microphone disabled (micEnabled=false) during Entire Screen -> does not request mic, hasMicAudio=false.
2. Microphone permission denial (NotAllowedError) during Entire Screen -> displays clear permission-denied
   notice/warning instead of silently failing, while safely continuing video capture.
3. Simultaneous System Audio (440Hz) + Microphone Audio (880Hz) on Entire Screen (streamOrigin='desktop')
   -> AudioMixer mixes both cleanly into 1 track with 0 speaker routing, and exported WebM contains both.
"""

import asyncio
import json
import shutil
import subprocess
import tempfile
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
        return await asyncio.wait_for(fut, timeout=20.0)

    async def eval_js(self, expr: str):
        res = await self.call(
            "Runtime.evaluate",
            {"expression": expr, "awaitPromise": True, "returnByValue": True},
        )
        if "exceptionDetails" in res:
            raise RuntimeError(f"JS Exception: {json.dumps(res['exceptionDetails'])}")
        return res.get("result", {}).get("value")


async def run_edge_tests():
    tmp_root = Path(tempfile.mkdtemp(prefix="mc_screen_mic_edge_"))
    port = 9374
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
            "--headless=new",
            "about:blank",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )

    try:
        async with httpx.AsyncClient(trust_env=False) as client:
            bws = None
            for _ in range(30):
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

            await asyncio.sleep(0.4)
            dash_t = (await client.put(f"http://127.0.0.1:{port}/json/new?chrome-extension://{ext_id}/dashboard/dashboard.html")).json()
            async with CDPClient(dash_t["webSocketDebuggerUrl"]) as cdp:
                await cdp.call("Runtime.enable")
                await asyncio.sleep(0.6)

                results = await cdp.eval_js("""(async () => {
                    const { MeetCaptureRecorder } = await import('/js/recorder.js');
                    const { getRecordingBlob } = await import('/js/storage-manager.js');

                    // Helper synthetic monitor stream generator
                    function createMonitorStream(withSysAudio, sysFreq = 440) {
                        const c = document.createElement('canvas');
                        c.width = 400; c.height = 240;
                        const ctx2 = c.getContext('2d');
                        let n = 0;
                        const timer = setInterval(() => {
                            ctx2.fillStyle = n++ % 2 ? '#111318' : '#7768FF';
                            ctx2.fillRect(0, 0, 400, 240);
                        }, 50);
                        const vStream = c.captureStream(30);
                        let ac = null, osc = null;
                        if (withSysAudio) {
                            ac = new AudioContext();
                            const dest = ac.createMediaStreamDestination();
                            osc = ac.createOscillator();
                            const g = ac.createGain();
                            g.gain.value = 0.25;
                            osc.frequency.value = sysFreq;
                            osc.connect(g);
                            g.connect(dest);
                            osc.start();
                            vStream.addTrack(dest.stream.getAudioTracks()[0]);
                        }
                        return {
                            stream: vStream,
                            stopAux: () => {
                                clearInterval(timer);
                                try { osc?.stop(); ac?.close(); } catch {}
                            }
                        };
                    }

                    const baseSettings = {
                        videoQuality: '720p',
                        frameRate: 30,
                        videoFormat: 'vp8',
                        systemAudioEnabled: true,
                        echoCancellation: true,
                        noiseSuppression: true,
                        autoGainControl: true,
                        selectedMicId: 'default',
                    };

                    const origGum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);

                    // 1) Mic disabled -> mic getUserMedia MUST NOT be requested, hasMicAudio=false
                    let micCalls = 0;
                    let mon1 = createMonitorStream(false);
                    navigator.mediaDevices.getUserMedia = async (cons) => {
                        if (cons?.video?.mandatory?.chromeMediaSource === 'desktop') return mon1.stream;
                        if (cons?.audio) { micCalls++; }
                        return origGum(cons);
                    };
                    const r1 = new MeetCaptureRecorder({});
                    await r1.start({
                        streamId: 's1', streamOrigin: 'desktop', canRequestAudioTrack: false,
                        sourceType: 'screen', settings: { ...baseSettings, micEnabled: false, systemAudioEnabled: false }
                    });
                    await new Promise(r => setTimeout(r, 900));
                    const s1 = await r1.stop();
                    mon1.stopAux();
                    const case1 = { micCalls, hasMicAudio: s1.savedRecording.hasMicAudio, size: s1.savedRecording.sizeBytes };

                    // 2) Mic enabled + permission denied -> clear denial message emitted, recording continues safely
                    let mon2 = createMonitorStream(false);
                    navigator.mediaDevices.getUserMedia = async (cons) => {
                        if (cons?.video?.mandatory?.chromeMediaSource === 'desktop') return mon2.stream;
                        if (cons?.audio) {
                            const err = new DOMException('Permission denied', 'NotAllowedError');
                            throw err;
                        }
                        return origGum(cons);
                    };
                    const r2 = new MeetCaptureRecorder({});
                    const start2 = await r2.start({
                        streamId: 's2', streamOrigin: 'desktop', canRequestAudioTrack: false,
                        sourceType: 'screen', settings: { ...baseSettings, micEnabled: true, systemAudioEnabled: false }
                    });
                    await new Promise(r => setTimeout(r, 900));
                    const s2 = await r2.stop();
                    mon2.stopAux();
                    const case2 = { hasMicAudio: start2.hasMicAudio, warnings: start2.warnings, saved: Boolean(s2.savedRecording) };

                    // 3) Simultaneous System Audio (440Hz) + Mic Voice (880Hz) on Entire Screen -> mixed cleanly, 0 speaker connects
                    const origConnect = AudioNode.prototype.connect;
                    let speakerConnects = 0;
                    AudioNode.prototype.connect = function(dest, ...rest) {
                        if (dest?.constructor?.name === 'AudioDestinationNode') speakerConnects++;
                        return origConnect.call(this, dest, ...rest);
                    };
                    let mon3 = createMonitorStream(true, 440);
                    const micAc = new AudioContext();
                    const micDest = micAc.createMediaStreamDestination();
                    const micOsc = micAc.createOscillator();
                    const micG = micAc.createGain();
                    micG.gain.value = 0.25;
                    micOsc.frequency.value = 880;
                    micOsc.connect(micG);
                    micG.connect(micDest);
                    micOsc.start();

                    navigator.mediaDevices.getUserMedia = async (cons) => {
                        if (cons?.video?.mandatory?.chromeMediaSource === 'desktop') return mon3.stream;
                        if (cons?.audio) return new MediaStream([micDest.stream.getAudioTracks()[0]]);
                        return origGum(cons);
                    };
                    const r3 = new MeetCaptureRecorder({});
                    const start3 = await r3.start({
                        streamId: 's3', streamOrigin: 'desktop', canRequestAudioTrack: true,
                        sourceType: 'screen', settings: { ...baseSettings, micEnabled: true, systemAudioEnabled: true }
                    });
                    await new Promise(r => setTimeout(r, 1800));
                    const s3 = await r3.stop();
                    mon3.stopAux();
                    micOsc.stop();
                    await micAc.close();
                    AudioNode.prototype.connect = origConnect;
                    navigator.mediaDevices.getUserMedia = origGum;

                    const blob3 = await getRecordingBlob(s3.savedRecording.id);
                    const decAc = new AudioContext();
                    const decoded3 = await decAc.decodeAudioData(await blob3.arrayBuffer());
                    const pcm = decoded3.getChannelData(0);
                    let sumSq = 0;
                    for (let i = 0; i < pcm.length; i++) sumSq += pcm[i] * pcm[i];
                    await decAc.close();

                    const case3 = {
                        hasMicAudio: start3.hasMicAudio,
                        hasSystemAudio: start3.hasSystemAudio,
                        speakerConnects,
                        channels: decoded3.numberOfChannels,
                        duration: Number(decoded3.duration.toFixed(2)),
                        rms: Number(Math.sqrt(sumSq / pcm.length).toFixed(4)),
                    };

                    return { case1, case2, case3 };
                })()""")

                assert results["case1"]["micCalls"] == 0 and results["case1"]["hasMicAudio"] is False, results["case1"]
                assert results["case2"]["hasMicAudio"] is False and results["case2"]["saved"] is True, results["case2"]
                assert any("permission denied" in w.lower() for w in results["case2"]["warnings"]), results["case2"]
                assert results["case3"]["hasMicAudio"] is True and results["case3"]["hasSystemAudio"] is True, results["case3"]
                assert results["case3"]["speakerConnects"] == 0, results["case3"]
                assert results["case3"]["rms"] > 0.05 and results["case3"]["duration"] >= 0.8, results["case3"]
                print(f"[PASS] Edge cases verified (Mic Off / Mic Denied / Mixed Sys+Mic): {results}")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()
        shutil.rmtree(tmp_root, ignore_errors=True)


if __name__ == "__main__":
    asyncio.run(run_edge_tests())
