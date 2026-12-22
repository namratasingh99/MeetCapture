import {
  MSG,
  RECORDING_STATUS,
  SOURCE_LABELS,
  applyTheme,
  formatBytes,
  formatDuration,
} from '../js/constants.js';
import { getSettings } from '../js/storage-manager.js';
import { PipControlsManager } from '../js/pip-controls.js';
import { MeetCaptureRecorder } from '../js/recorder.js';

const recPill = document.getElementById('fc-rec-pill');
const recLabel = document.getElementById('fc-rec-label');
const sourceEl = document.getElementById('fc-source');
const timerEl = document.getElementById('fc-timer');
const subEl = document.getElementById('fc-sub');
const btnPinPip = document.getElementById('fc-pin-pip');
const controlsEl = document.getElementById('fc-controls');
const btnPause = document.getElementById('fc-pause');
const btnResume = document.getElementById('fc-resume');
const btnStop = document.getElementById('fc-stop');
const doneEl = document.getElementById('fc-done');
const doneMsg = document.getElementById('fc-done-msg');
const btnOpenLib = document.getElementById('fc-open-lib');

let settings = {};
let state = {
  status: RECORDING_STATUS.WAITING_PERMISSION,
  elapsedMs: 0,
  sizeBytes: 0,
  sourceType: 'tab',
};
let syncedAt = Date.now();
let tickInterval = null;
let autoCloseTimer = null;

function notifyStatusToBg(snapshot) {
  try {
    chrome.runtime.sendMessage(
      { type: MSG.OFFSCREEN_STATUS_EVENT, payload: snapshot },
      () => void chrome.runtime.lastError
    );
  } catch {
    // Ignore
  }
}

const localRecorder = new MeetCaptureRecorder({
  onStatusChange: (snapshot) => {
    notifyStatusToBg(snapshot);
    renderState(snapshot);
  },
});

const pipControls = new PipControlsManager({
  onClose: async () => {
    if (
      state.status === RECORDING_STATUS.RECORDING ||
      state.status === RECORDING_STATUS.PAUSED
    ) {
      try {
        const win = await chrome.windows.getCurrent();
        if (win?.id) {
          await chrome.windows.update(win.id, { state: 'normal', focused: true });
        }
      } catch {
        // Ignore
      }
    } else {
      window.close();
    }
  },
});

function sendBg(type, payload = {}) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type, payload }, (resp) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(resp || { ok: false });
    });
  });
}

function updateTimer() {
  if (
    state.status !== RECORDING_STATUS.RECORDING &&
    state.status !== RECORDING_STATUS.PAUSED
  ) {
    timerEl.textContent = '00:00:00';
    return;
  }
  let ms = state.elapsedMs || 0;
  if (state.status === RECORDING_STATUS.RECORDING) {
    ms += Date.now() - syncedAt;
  }
  timerEl.textContent = formatDuration(ms);
}

function renderState(next) {
  state = { ...state, ...next };
  syncedAt = Date.now();
  pipControls.updateState(state);

  const st = state.status || RECORDING_STATUS.READY;
  const srcName = SOURCE_LABELS[state.sourceType] || 'Capture';
  sourceEl.textContent = state.isGoogleMeet ? `${srcName} • Meet` : srcName;

  if (st === RECORDING_STATUS.WAITING_PERMISSION) {
    if (autoCloseTimer) {
      clearTimeout(autoCloseTimer);
      autoCloseTimer = null;
    }
    recPill.className = 'rec-pill state-paused';
    recLabel.textContent = 'SHARE';
    controlsEl.classList.remove('hidden');
    doneEl.classList.add('hidden');
    btnPause.classList.remove('hidden');
    btnPause.disabled = true;
    btnResume.classList.add('hidden');
    btnStop.disabled = true;
    btnPinPip.classList.add('hidden');
    subEl.textContent = 'Select source and click Share in Chrome window...';
  } else if (st === RECORDING_STATUS.RECORDING) {
    if (autoCloseTimer) {
      clearTimeout(autoCloseTimer);
      autoCloseTimer = null;
    }
    recPill.className = 'rec-pill state-recording';
    recLabel.textContent = 'REC';
    controlsEl.classList.remove('hidden');
    doneEl.classList.add('hidden');
    btnPause.classList.remove('hidden');
    btnPause.disabled = false;
    btnResume.classList.add('hidden');
    btnStop.disabled = false;
    btnPinPip.classList.toggle('hidden', !PipControlsManager.isSupported() || pipControls.isOpen());
    subEl.textContent = `Recording • ${formatBytes(state.sizeBytes)} captured`;
  } else if (st === RECORDING_STATUS.PAUSED) {
    if (autoCloseTimer) {
      clearTimeout(autoCloseTimer);
      autoCloseTimer = null;
    }
    recPill.className = 'rec-pill state-paused';
    recLabel.textContent = 'PAUSED';
    controlsEl.classList.remove('hidden');
    doneEl.classList.add('hidden');
    btnPause.classList.add('hidden');
    btnResume.classList.remove('hidden');
    btnResume.disabled = false;
    btnStop.disabled = false;
    btnPinPip.classList.toggle('hidden', !PipControlsManager.isSupported() || pipControls.isOpen());
    subEl.textContent = `Paused • ${formatBytes(state.sizeBytes)} captured`;
  } else if (st === RECORDING_STATUS.PROCESSING) {
    if (autoCloseTimer) {
      clearTimeout(autoCloseTimer);
      autoCloseTimer = null;
    }
    recPill.className = 'rec-pill state-processing';
    recLabel.textContent = 'SAVING';
    controlsEl.classList.remove('hidden');
    doneEl.classList.add('hidden');
    btnPause.disabled = true;
    btnResume.disabled = true;
    btnStop.disabled = true;
    btnPinPip.classList.add('hidden');
    subEl.textContent = 'Finalizing WebM chunks to IndexedDB...';
  } else if (st === RECORDING_STATUS.SAVED) {
    recPill.className = 'rec-pill state-saved';
    recLabel.textContent = 'SAVED';
    controlsEl.classList.add('hidden');
    doneEl.classList.remove('hidden');
    btnPinPip.classList.add('hidden');
    const rec = state.savedRecording;
    doneMsg.textContent = rec
      ? `Saved (${formatDuration(rec.durationMs)})`
      : 'Recording saved locally';
    subEl.textContent = rec?.filename || 'Closing control window...';

    if (!autoCloseTimer) {
      autoCloseTimer = setTimeout(() => {
        window.close();
      }, 1800);
    }
  } else if (st === RECORDING_STATUS.ERROR) {
    recPill.className = 'rec-pill state-paused';
    recLabel.textContent = 'ERROR';
    controlsEl.classList.add('hidden');
    doneEl.classList.remove('hidden');
    btnPinPip.classList.add('hidden');
    doneMsg.textContent = state.error || 'Recording error';
    subEl.textContent = 'Check MeetCapture for details';
    if (!autoCloseTimer) {
      autoCloseTimer = setTimeout(() => {
        window.close();
      }, 3000);
    }
  }

  updateTimer();
  if (tickInterval) clearInterval(tickInterval);
  if (st === RECORDING_STATUS.RECORDING) {
    tickInterval = setInterval(updateTimer, 250);
  }
}

btnPinPip.addEventListener('click', async () => {
  try {
    const res = await pipControls.open({
      initialStatus: state.status,
      sourceType: state.sourceType,
      theme: settings.theme,
    });
    if (res.ok) {
      pipControls.updateState(state);
      btnPinPip.classList.add('hidden');
      const win = await chrome.windows.getCurrent();
      if (win?.id) {
        await chrome.windows.update(win.id, { state: 'minimized' });
      }
    }
  } catch (err) {
    subEl.textContent = err?.message || 'Unable to open Always-on-Top PiP window';
  }
});

btnPause.addEventListener('click', async () => {
  btnPause.disabled = true;
  await sendBg(MSG.PAUSE_RECORDING);
});

btnResume.addEventListener('click', async () => {
  btnResume.disabled = true;
  await sendBg(MSG.RESUME_RECORDING);
});

btnStop.addEventListener('click', async () => {
  btnStop.disabled = true;
  await sendBg(MSG.STOP_RECORDING);
});

btnOpenLib.addEventListener('click', () => {
  if (autoCloseTimer) clearTimeout(autoCloseTimer);
  sendBg(MSG.OPEN_PAGE, { path: 'recordings/recordings.html' }).then(() => {
    window.close();
  });
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg?.type) return false;

  if (msg.type === MSG.HOST_START) {
    localRecorder
      .start(msg.payload)
      .then((snap) => sendResponse({ ok: true, state: snap }))
      .catch((err) =>
        sendResponse({ ok: false, error: err?.message || 'Failed to start capture.' })
      );
    return true;
  }

  if (msg.type === MSG.HOST_PAUSE) {
    sendResponse({ ok: true, state: localRecorder.pause() });
    return false;
  }

  if (msg.type === MSG.HOST_RESUME) {
    sendResponse({ ok: true, state: localRecorder.resume() });
    return false;
  }

  if (msg.type === MSG.HOST_STOP) {
    localRecorder
      .stop(msg.payload?.reason || 'user_stop')
      .then((snap) => sendResponse({ ok: true, state: snap }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'Failed to stop.' }));
    return true;
  }

  if (msg.type === MSG.HOST_GET_STATUS) {
    sendResponse({ ok: true, state: localRecorder.getStateSnapshot() });
    return false;
  }

  if (msg.type === MSG.STATE_UPDATED && msg.payload) {
    // Ignore READY transition from background while showing brief SAVED toast
    if (state.status === RECORDING_STATUS.SAVED && msg.payload.status === RECORDING_STATUS.READY) {
      return false;
    }
    renderState(msg.payload);
  }
  return false;
});

async function init() {
  settings = await getSettings();
  applyTheme(settings.theme);
  if (!PipControlsManager.isSupported()) {
    btnPinPip.classList.add('hidden');
  }

  const params = new URLSearchParams(window.location.search);
  if (params.get('mode') === 'host') {
    renderState({ status: RECORDING_STATUS.WAITING_PERMISSION, elapsedMs: 0 });
    await sendBg(MSG.HOST_READY);
    return;
  }

  const resp = await sendBg(MSG.GET_STATE);
  if (resp.ok && resp.state) {
    renderState(resp.state);
  }
}

init();
