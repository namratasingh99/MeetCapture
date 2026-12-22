(() => {
  if (window.__meetCaptureBubbleInjected) return;
  window.__meetCaptureBubbleInjected = true;

  const SETTINGS_KEY = 'meetcapture_settings';
  const MSG_CAMERA_BUBBLE_SYNC = 'mc:camera-bubble-sync';
  const MSG_STATE_UPDATED = 'mc:state-updated';
  const MSG_GET_STATE = 'mc:get-state';

  let host = null;
  let shadow = null;
  let containerEl = null;
  let bubbleCircle = null;
  let videoEl = null;
  let permCard = null;
  let hiddenChip = null;

  let cameraStream = null;
  let bubbleEnabled = false;
  let bubbleHidden = false;
  let isRecording = false;
  let posLeft = 24;
  let posBottom = 24;

  function stopCameraStream() {
    if (videoEl) {
      try {
        videoEl.pause();
        videoEl.srcObject = null;
      } catch {
        // Ignore
      }
    }
    if (cameraStream) {
      for (const track of cameraStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore
        }
      }
      cameraStream = null;
    }
  }

  function ensureHost() {
    if (host && document.documentElement.contains(host)) return;
    host = document.createElement('div');
    host.id = 'meetcapture-camera-bubble-root';
    host.style.cssText =
      'position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;';
    shadow = host.attachShadow({ mode: 'open' });

    shadow.innerHTML = `
      <style>
        * { box-sizing: border-box; font-family: 'Inter', system-ui, -apple-system, sans-serif; }
        .mc-wrap {
          position: fixed;
          left: ${posLeft}px;
          bottom: ${posBottom}px;
          z-index: 2147483647;
          pointer-events: auto;
          user-select: none;
          touch-action: none;
        }
        .mc-hidden { display: none !important; }

        .mc-bubble {
          position: relative;
          width: 148px;
          height: 148px;
          border-radius: 50%;
          overflow: hidden;
          background: #111318;
          border: 3px solid #7768FF;
          box-shadow: 0 12px 30px rgba(0, 0, 0, 0.45);
          cursor: grab;
          transition: border-color 0.2s ease, box-shadow 0.2s ease;
        }
        .mc-bubble:active { cursor: grabbing; }
        .mc-bubble.is-recording {
          border-color: #FF4D5A;
          box-shadow: 0 0 0 3px rgba(255, 77, 90, 0.28), 0 12px 30px rgba(0, 0, 0, 0.5);
        }

        .mc-video {
          width: 100%;
          height: 100%;
          object-fit: cover;
          transform: scaleX(-1);
          display: block;
          background: #111318;
        }

        .mc-controls {
          position: absolute;
          left: 50%;
          bottom: 8px;
          transform: translateX(-50%);
          display: flex;
          gap: 6px;
          opacity: 0;
          transition: opacity 0.16s ease;
          background: rgba(17, 19, 24, 0.86);
          padding: 4px 7px;
          border-radius: 999px;
          border: 1px solid rgba(255, 255, 255, 0.18);
        }
        .mc-bubble:hover .mc-controls,
        .mc-bubble:focus-within .mc-controls {
          opacity: 1;
        }

        .mc-icon-btn {
          border: none;
          background: transparent;
          color: #ffffff;
          font-size: 11px;
          font-weight: 600;
          cursor: pointer;
          padding: 2px 6px;
          border-radius: 999px;
          line-height: 1.2;
        }
        .mc-icon-btn:hover { background: rgba(255, 255, 255, 0.15); }
        .mc-icon-btn.danger:hover { background: rgba(255, 77, 90, 0.35); }

        .mc-perm-card {
          width: 256px;
          background: #1B1F27;
          color: #FFFFFF;
          border: 1px solid rgba(119, 104, 255, 0.5);
          border-radius: 14px;
          padding: 12px;
          box-shadow: 0 14px 32px rgba(0, 0, 0, 0.45);
          cursor: grab;
        }
        .mc-perm-title {
          font-size: 12.5px;
          font-weight: 700;
          margin: 0 0 4px;
        }
        .mc-perm-desc {
          font-size: 11px;
          line-height: 1.4;
          color: #A1A9B8;
          margin: 0 0 10px;
        }
        .mc-perm-actions {
          display: flex;
          gap: 6px;
        }
        .mc-btn {
          border: none;
          border-radius: 8px;
          padding: 6px 10px;
          font-size: 11.5px;
          font-weight: 600;
          cursor: pointer;
        }
        .mc-btn-primary { background: #7768FF; color: #FFFFFF; flex: 1; }
        .mc-btn-primary:hover { background: #897CFF; }
        .mc-btn-ghost { background: #232833; color: #A1A9B8; }
        .mc-btn-ghost:hover { color: #FFFFFF; }

        .mc-chip {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          background: #1B1F27;
          color: #FFFFFF;
          border: 1px solid rgba(255, 255, 255, 0.16);
          border-radius: 999px;
          padding: 6px 11px;
          font-size: 11.5px;
          font-weight: 600;
          box-shadow: 0 8px 20px rgba(0, 0, 0, 0.35);
          cursor: grab;
        }
        .mc-chip button {
          border: none;
          background: #7768FF;
          color: #FFFFFF;
          border-radius: 999px;
          padding: 3px 8px;
          font-size: 11px;
          font-weight: 600;
          cursor: pointer;
        }
        .mc-chip .mc-close {
          background: transparent;
          color: #A1A9B8;
          padding: 2px 4px;
        }
      </style>

      <div id="mc-wrap" class="mc-wrap mc-hidden">
        <div id="mc-bubble" class="mc-bubble mc-hidden" title="Drag to move camera bubble">
          <video id="mc-video" class="mc-video" autoplay muted playsinline></video>
          <div class="mc-controls">
            <button id="mc-btn-hide" class="mc-icon-btn" type="button" title="Hide camera bubble">Hide</button>
            <button id="mc-btn-off" class="mc-icon-btn danger" type="button" title="Disable camera bubble">&times;</button>
          </div>
        </div>

        <div id="mc-perm-card" class="mc-perm-card mc-hidden">
          <p class="mc-perm-title">MeetCapture Camera Bubble</p>
          <p id="mc-perm-desc" class="mc-perm-desc">
            Allow camera access on Google Meet to show a circular live self-view inside your recording. Stays 100% local and won't affect Meet's own camera.
          </p>
          <div class="mc-perm-actions">
            <button id="mc-btn-allow" class="mc-btn mc-btn-primary" type="button">Allow Camera</button>
            <button id="mc-btn-dismiss" class="mc-btn mc-btn-ghost" type="button">Disable</button>
          </div>
        </div>

        <div id="mc-chip" class="mc-chip mc-hidden" title="Drag or show camera bubble">
          <span>Camera Hidden</span>
          <button id="mc-btn-show" type="button">Show</button>
          <button id="mc-btn-chip-off" class="mc-close" type="button" title="Turn off">&times;</button>
        </div>
      </div>
    `;

    containerEl = shadow.getElementById('mc-wrap');
    bubbleCircle = shadow.getElementById('mc-bubble');
    videoEl = shadow.getElementById('mc-video');
    permCard = shadow.getElementById('mc-perm-card');
    hiddenChip = shadow.getElementById('mc-chip');

    setupDragging(containerEl);
    wireControls();

    (document.body || document.documentElement).appendChild(host);
  }

  function applyPosition() {
    if (!containerEl) return;
    const maxLeft = Math.max(8, window.innerWidth - 170);
    const maxBottom = Math.max(8, window.innerHeight - 170);
    posLeft = Math.min(Math.max(8, posLeft), maxLeft);
    posBottom = Math.min(Math.max(8, posBottom), maxBottom);
    containerEl.style.left = `${posLeft}px`;
    containerEl.style.bottom = `${posBottom}px`;
  }

  function setupDragging(target) {
    let dragging = false;
    let startX = 0;
    let startY = 0;
    let origLeft = posLeft;
    let origBottom = posBottom;

    target.addEventListener('pointerdown', (e) => {
      if (e.target && e.target.closest && e.target.closest('button')) return;
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      origLeft = posLeft;
      origBottom = posBottom;
      try {
        target.setPointerCapture(e.pointerId);
      } catch {
        // Ignore
      }
    });

    target.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      posLeft = origLeft + dx;
      posBottom = origBottom - dy;
      applyPosition();
    });

    const endDrag = (e) => {
      if (!dragging) return;
      dragging = false;
      try {
        target.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore
      }
    };
    target.addEventListener('pointerup', endDrag);
    target.addEventListener('pointercancel', endDrag);
  }

  async function disableBubbleSetting() {
    bubbleEnabled = false;
    bubbleHidden = false;
    stopCameraStream();
    render();
    try {
      const res = await chrome.storage.local.get(SETTINGS_KEY);
      const current = res[SETTINGS_KEY] || {};
      await chrome.storage.local.set({
        [SETTINGS_KEY]: { ...current, cameraBubbleEnabled: false },
      });
    } catch {
      // Ignore
    }
  }

  function wireControls() {
    shadow.getElementById('mc-btn-hide').addEventListener('click', () => {
      bubbleHidden = true;
      stopCameraStream();
      render();
    });

    shadow.getElementById('mc-btn-show').addEventListener('click', async () => {
      bubbleHidden = false;
      await syncCameraState();
    });

    shadow.getElementById('mc-btn-off').addEventListener('click', disableBubbleSetting);
    shadow.getElementById('mc-btn-dismiss').addEventListener('click', disableBubbleSetting);
    shadow.getElementById('mc-btn-chip-off').addEventListener('click', disableBubbleSetting);

    shadow.getElementById('mc-btn-allow').addEventListener('click', async () => {
      await startCameraStream(true);
    });
  }

  async function getCameraPermissionState() {
    if (!navigator.permissions?.query) return 'prompt';
    try {
      const res = await navigator.permissions.query({ name: 'camera' });
      return res.state;
    } catch {
      return 'prompt';
    }
  }

  async function startCameraStream(userTriggered = false) {
    if (!bubbleEnabled || bubbleHidden) return;
    ensureHost();

    if (!navigator.mediaDevices?.getUserMedia) {
      showPermissionCard('Camera API is unavailable in this browser.');
      return;
    }

    if (cameraStream && cameraStream.getVideoTracks().some((t) => t.readyState === 'live')) {
      renderBubbleLive();
      return;
    }

    try {
      // Use ideal constraints only (never exact) and audio:false so Google Meet's camera & mic are unaffected
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 480 },
          height: { ideal: 480 },
          facingMode: 'user',
        },
        audio: false,
      });

      if (!bubbleEnabled || bubbleHidden) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }

      cameraStream = stream;
      videoEl.srcObject = cameraStream;
      await videoEl.play().catch(() => {});

      const [vTrack] = cameraStream.getVideoTracks();
      if (vTrack) {
        vTrack.addEventListener('ended', () => {
          stopCameraStream();
          if (bubbleEnabled && !bubbleHidden) {
            showPermissionCard('Camera stream ended. Click Allow Camera to restart preview.');
          }
        });
      }

      renderBubbleLive();
    } catch (err) {
      stopCameraStream();
      const name = err?.name || '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        showPermissionCard(
          userTriggered
            ? 'Camera access was blocked for meet.google.com. Allow Camera in Chrome\'s address bar site settings, then click Allow Camera.'
            : 'Allow camera access on Google Meet to display your circular live self-view inside your recording.'
        );
      } else if (name === 'NotReadableError') {
        showPermissionCard(
          'Your webcam is currently locked exclusively by another app. Close the other app and click Retry.'
        );
      } else if (name === 'NotFoundError') {
        showPermissionCard('No camera device was found on this computer.');
      } else {
        showPermissionCard(`Camera unavailable (${err?.message || 'Error'}). Click Allow Camera to retry.`);
      }
    }
  }

  function showPermissionCard(msg) {
    ensureHost();
    containerEl.classList.remove('mc-hidden');
    bubbleCircle.classList.add('mc-hidden');
    hiddenChip.classList.add('mc-hidden');
    permCard.classList.remove('mc-hidden');
    const desc = shadow.getElementById('mc-perm-desc');
    if (desc && msg) desc.textContent = msg;
    applyPosition();
  }

  function renderBubbleLive() {
    ensureHost();
    containerEl.classList.remove('mc-hidden');
    permCard.classList.add('mc-hidden');
    hiddenChip.classList.add('mc-hidden');
    bubbleCircle.classList.remove('mc-hidden');
    bubbleCircle.classList.toggle('is-recording', isRecording);
    applyPosition();
  }

  function render() {
    if (!bubbleEnabled) {
      if (containerEl) containerEl.classList.add('mc-hidden');
      return;
    }
    ensureHost();
    containerEl.classList.remove('mc-hidden');
    if (bubbleHidden) {
      bubbleCircle.classList.add('mc-hidden');
      permCard.classList.add('mc-hidden');
      hiddenChip.classList.remove('mc-hidden');
      applyPosition();
      return;
    }
    if (cameraStream) {
      renderBubbleLive();
    } else {
      showPermissionCard();
    }
  }

  async function syncCameraState() {
    if (!bubbleEnabled) {
      stopCameraStream();
      render();
      return;
    }
    if (bubbleHidden) {
      stopCameraStream();
      render();
      return;
    }
    const perm = await getCameraPermissionState();
    if (perm === 'granted') {
      await startCameraStream(false);
    } else {
      showPermissionCard();
    }
  }

  async function loadInitialState() {
    try {
      const res = await chrome.storage.local.get(SETTINGS_KEY);
      const settings = res[SETTINGS_KEY] || {};
      bubbleEnabled = Boolean(settings.cameraBubbleEnabled);
      await syncCameraState();
    } catch {
      // Ignore
    }
    try {
      chrome.runtime.sendMessage({ type: MSG_GET_STATE }, (resp) => {
        if (chrome.runtime.lastError) return;
        if (resp?.ok && resp.state) {
          isRecording =
            resp.state.status === 'recording' || resp.state.status === 'paused';
          if (bubbleCircle) {
            bubbleCircle.classList.toggle('is-recording', isRecording);
          }
        }
      });
    } catch {
      // Ignore
    }
  }

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local' && changes[SETTINGS_KEY]) {
      const next = changes[SETTINGS_KEY].newValue || {};
      const nextEnabled = Boolean(next.cameraBubbleEnabled);
      if (nextEnabled !== bubbleEnabled) {
        bubbleEnabled = nextEnabled;
        if (bubbleEnabled) bubbleHidden = false;
        syncCameraState();
      }
    }
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg?.type) return false;
    if (msg.type === MSG_CAMERA_BUBBLE_SYNC) {
      bubbleEnabled = Boolean(msg.payload?.enabled);
      if (bubbleEnabled) bubbleHidden = false;
      syncCameraState().then(() => sendResponse({ ok: true }));
      return true;
    }
    if (msg.type === MSG_STATE_UPDATED && msg.payload) {
      const st = msg.payload.status;
      isRecording = st === 'recording' || st === 'paused';
      if (bubbleCircle) {
        bubbleCircle.classList.toggle('is-recording', isRecording);
      }
      // If recording stopped and user didn't want bubble lingering, keep per user setting;
      // camera stream is always released when disabled or leaving Meet.
    }
    return false;
  });

  window.addEventListener('resize', applyPosition);
  window.addEventListener('pagehide', stopCameraStream);
  window.addEventListener('beforeunload', stopCameraStream);

  loadInitialState();
})();
