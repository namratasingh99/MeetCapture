import {
  MSG,
  RECORDING_STATUS,
  SOURCE_LABELS,
  SOURCE_TYPES,
  applyTheme,
  formatBytes,
  formatDuration,
} from '../js/constants.js';
import { getSettings, saveSettings } from '../js/storage-manager.js';
import {
  getMicPermissionState,
  listMicrophones,
  requestMicrophonePermissionDirect,
} from '../js/mic-helper.js';
import { PipControlsManager } from '../js/pip-controls.js';
import { MeetCaptureRecorder } from '../js/recorder.js';

const setupView = document.getElementById('ss-setup-view');
const floatingView = document.getElementById('ss-floating-view');

const micBadge = document.getElementById('ss-mic-badge');
const micStatusEl = document.getElementById('ss-mic-status');
const btnAllowMic = document.getElementById('ss-btn-allow-mic');
const toggleMic = document.getElementById('ss-toggle-mic');
const toggleSys = document.getElementById('ss-toggle-sys');
const alertEl = document.getElementById('ss-alert');
const alertMsgEl = document.getElementById('ss-alert-msg');
const btnCancel = document.getElementById('ss-btn-cancel');
const btnSelect = document.getElementById('ss-btn-select');

const recPill = document.getElementById('ss-rec-pill');
const recLabel = document.getElementById('ss-rec-label');
const sourceEl = document.getElementById('ss-source');
const timerEl = document.getElementById('ss-timer');
const subEl = document.getElementById('ss-sub');
const btnPinPip = document.getElementById('ss-pin-pip');
const fcControls = document.getElementById('ss-fc-controls');
const btnPause = document.getElementById('ss-fc-pause');
const btnResume = document.getElementById('ss-fc-resume');
const btnStop = document.getElementById('ss-fc-stop');
const fcDone = document.getElementById('ss-fc-done');
const fcDoneMsg = document.getElementById('ss-fc-done-msg');
const btnOpenLib = document.getElementById('ss-fc-open-lib');

let settings = {};
let effectiveSettings = {};
let cachedTab = null;
let cachedWin = null;
let micPermission = 'prompt';
let recordingStarted = false;
let cancelNotified = false;
let desktopRequestId = null;

let state = {
  status: RECORDING_STATUS.WAITING_PERMISSION,
  elapsedMs: 0,
  sizeBytes: 0,
  sourceType: SOURCE_TYPES.SCREEN,
};
let syncedAt = Date.now();
let tickInterval = null;
let autoCloseTimer = null;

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
    renderFloatingState(snapshot);
  },
});

const pipControls = new PipControlsManager({
  onClose: async () => {
    if (
      state.status === RECORDING_STATUS.RECORDING ||
      state.status === RECORDING_STATUS.PAUSED
    ) {
      await showCompactControlsWindow();
    } else {
      window.close();
    }
  },
});

function showAlert(message, isError = false) {
  if (!message) {
    alertEl.classList.add('hidden');
    alertMsgEl.textContent = '';
    return;
  }
  alertEl.classList.remove('hidden');
  alertEl.classList.toggle('is-error', isError);
  alertMsgEl.textContent = message;
}

async function refreshMicSection() {
  micPermission = await getMicPermissionState();
  const devices = await listMicrophones();
  const micWanted = Boolean(effectiveSettings.micEnabled);

  toggleMic.checked = micWanted;

  if (!micWanted) {
    micBadge.textContent = 'Off';
    micBadge.className = 'ss-badge';
    btnAllowMic.classList.add('hidden');
    micStatusEl.textContent = 'Microphone disabled — toggle ON to include your voice';
    showAlert('');
    return;
  }

  if (micPermission === 'granted') {
    if (devices.length === 0) {
      micBadge.textContent = 'No Mic';
      micBadge.className = 'ss-badge is-warn';
      btnAllowMic.classList.add('hidden');
      micStatusEl.textContent = 'Permission granted, but no microphone device was detected';
      showAlert('No microphone device was detected. Your screen will record without voice.', false);
    } else {
      const selected =
        devices.find((d) => d.deviceId === effectiveSettings.selectedMicId) || devices[0];
      micBadge.textContent = 'Ready';
      micBadge.className = 'ss-badge is-ok';
      btnAllowMic.classList.add('hidden');
      micStatusEl.textContent = `Voice active: ${selected.label}`;
      showAlert('');
    }
  } else if (micPermission === 'denied') {
    micBadge.textContent = 'Denied';
    micBadge.className = 'ss-badge is-err';
    btnAllowMic.textContent = 'Retry Mic';
    btnAllowMic.classList.remove('hidden');
    micStatusEl.textContent = 'Permission denied in Chrome site settings';
    showAlert(
      'Microphone permission is denied. Allow Microphone in Chrome site settings and click Retry Mic, or recording will continue without your voice.',
      true
    );
  } else {
    micBadge.textContent = 'Allow Required';
    micBadge.className = 'ss-badge is-warn';
    btnAllowMic.textContent = 'Allow Mic';
    btnAllowMic.classList.remove('hidden');
    micStatusEl.textContent = 'Click "Allow Mic" to grant voice access before selecting screen';
    showAlert(
      'Microphone voice is enabled, but Chrome needs permission first. Click "Allow Mic" above so your voice is captured cleanly.',
      false
    );
  }
}

async function cancelSelection(reason, message = null) {
  if (cancelNotified || recordingStarted) return;
  cancelNotified = true;
  if (desktopRequestId !== null && chrome.desktopCapture?.cancelChooseDesktopMedia) {
    try {
      chrome.desktopCapture.cancelChooseDesktopMedia(desktopRequestId);
    } catch {
      // Ignore
    }
    desktopRequestId = null;
  }
  await sendBg(MSG.SCREEN_SELECTOR_CANCEL, { reason, message });
  window.close();
}

async function showCompactControlsWindow() {
  setupView.classList.add('hidden');
  floatingView.classList.remove('hidden');
  try {
    if (cachedWin?.id) {
      let left = 40;
      let top = 40;
      try {
        const cur = await chrome.windows.get(cachedWin.id);
        if (typeof cur.left === 'number' && typeof cur.width === 'number') {
          left = Math.max(20, cur.left + cur.width - 356);
          top = Math.max(20, cur.top + cur.height - 186);
        }
      } catch {
        // Use fallback
      }
      await chrome.windows.update(cachedWin.id, {
        state: 'normal',
        width: 356,
        height: 186,
        left,
        top,
        focused: true,
      });
    }
  } catch {
    // Ignore window resize errors
  }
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

function renderFloatingState(next) {
  state = { ...state, ...next };
  syncedAt = Date.now();
  pipControls.updateState(state);

  const st = state.status || RECORDING_STATUS.READY;
  sourceEl.textContent = state.isGoogleMeet
    ? `${SOURCE_LABELS[SOURCE_TYPES.SCREEN]} • Meet`
    : SOURCE_LABELS[SOURCE_TYPES.SCREEN];

  if (st === RECORDING_STATUS.RECORDING) {
    if (autoCloseTimer) {
      clearTimeout(autoCloseTimer);
      autoCloseTimer = null;
    }
    recPill.className = 'rec-pill state-recording';
    recLabel.textContent = 'REC';
    fcControls.classList.remove('hidden');
    fcDone.classList.add('hidden');
    btnPause.classList.remove('hidden');
    btnPause.disabled = false;
    btnResume.classList.add('hidden');
    btnStop.disabled = false;
    btnPinPip.classList.toggle('hidden', !PipControlsManager.isSupported() || pipControls.isOpen());

    if (state.notice) {
      subEl.textContent = state.notice;
    } else if (state.warnings?.length > 0) {
      subEl.textContent = state.warnings[state.warnings.length - 1];
    } else {
      const audioParts = [];
      if (state.hasSystemAudio) audioParts.push('Sys');
      if (state.hasMicAudio) audioParts.push('Mic');
      const audioStr = audioParts.length > 0 ? audioParts.join(' + ') : 'Video Only';
      subEl.textContent = `${audioStr} • ${formatBytes(state.sizeBytes)}`;
    }
  } else if (st === RECORDING_STATUS.PAUSED) {
    if (autoCloseTimer) {
      clearTimeout(autoCloseTimer);
      autoCloseTimer = null;
    }
    recPill.className = 'rec-pill state-paused';
    recLabel.textContent = 'PAUSED';
    fcControls.classList.remove('hidden');
    fcDone.classList.add('hidden');
    btnPause.classList.add('hidden');
    btnResume.classList.remove('hidden');
    btnResume.disabled = false;
    btnStop.disabled = false;
    btnPinPip.classList.toggle('hidden', !PipControlsManager.isSupported() || pipControls.isOpen());
    subEl.textContent = `Paused • ${formatBytes(state.sizeBytes)}`;
  } else if (st === RECORDING_STATUS.PROCESSING) {
    if (autoCloseTimer) {
      clearTimeout(autoCloseTimer);
      autoCloseTimer = null;
    }
    recPill.className = 'rec-pill state-processing';
    recLabel.textContent = 'SAVING';
    fcControls.classList.remove('hidden');
    fcDone.classList.add('hidden');
    btnPause.disabled = true;
    btnResume.disabled = true;
    btnStop.disabled = true;
    btnPinPip.classList.add('hidden');
    subEl.textContent = 'Finalizing WebM chunks...';
  } else if (st === RECORDING_STATUS.SAVED) {
    recPill.className = 'rec-pill state-saved';
    recLabel.textContent = 'SAVED';
    fcControls.classList.add('hidden');
    fcDone.classList.remove('hidden');
    btnPinPip.classList.add('hidden');
    const rec = state.savedRecording;
    fcDoneMsg.textContent = rec ? `Saved (${formatDuration(rec.durationMs)})` : 'Recording saved locally';
    subEl.textContent = rec?.filename || 'Closing control window...';
    if (!autoCloseTimer) {
      autoCloseTimer = setTimeout(() => {
        window.close();
      }, 1800);
    }
  } else if (st === RECORDING_STATUS.ERROR) {
    recPill.className = 'rec-pill state-paused';
    recLabel.textContent = 'ERROR';
    fcControls.classList.add('hidden');
    fcDone.classList.remove('hidden');
    btnPinPip.classList.add('hidden');
    fcDoneMsg.textContent = state.error || 'Recording error';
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

async function handleChosenStream(streamId, options) {
  desktopRequestId = null;

  if (chrome.runtime.lastError) {
    const errMsg = chrome.runtime.lastError.message || 'Chrome could not open the screen picker.';
    btnSelect.disabled = false;
    btnSelect.textContent = 'Select Entire Screen';
    btnCancel.disabled = false;
    showAlert(errMsg, true);
    return;
  }

  // User clicked Cancel in Chrome's native picker
  if (!streamId) {
    await cancelSelection(
      'picker_cancelled',
      "Sharing Not Started – Select a source in Chrome's sharing window and click Share to start recording."
    );
    return;
  }

  btnSelect.disabled = true;
  btnCancel.disabled = true;
  btnSelect.textContent = 'Starting Recording...';

  try {
    const started = await localRecorder.start({
      streamId,
      streamOrigin: 'desktop',
      canRequestAudioTrack: Boolean(options?.canRequestAudioTrack),
      sourceType: SOURCE_TYPES.SCREEN,
      isGoogleMeet: Boolean(effectiveSettings.isGoogleMeet),
      tabTitle: '',
      tabUrl: '',
      settings: effectiveSettings,
    });

    if (!started || started.status !== RECORDING_STATUS.RECORDING) {
      throw new Error('MediaRecorder did not enter recording state.');
    }

    recordingStarted = true;
    const startBgResp = await sendBg(MSG.SCREEN_SELECTOR_STARTED, {
      tabId: cachedTab?.id ?? null,
      windowId: cachedWin?.id ?? null,
      state: started,
    });

    const nativeActive = Boolean(startBgResp?.nativeControls?.active);
    const nativeNotice = !nativeActive && startBgResp?.nativeControls?.reason
      ? `Capture exclusion unavailable (${startBgResp.nativeControls.reason}). Using Document PiP fallback.`
      : null;

    if (nativeNotice) {
      started.notice = nativeNotice;
    }
    renderFloatingState(started);

    if (nativeActive && cachedWin?.id) {
      // Native Always-on-Top companion owns desktop controls & WDA_EXCLUDEFROMCAPTURE.
      // Minimize this host window immediately so only the capture-excluded native controls show.
      setupView.classList.add('hidden');
      floatingView.classList.remove('hidden');
      try {
        await chrome.windows.update(cachedWin.id, { state: 'minimized' });
      } catch {
        await showCompactControlsWindow();
      }
      return;
    }

    // Fallback when native companion is not installed/connected: open Document PiP or compact floating controls.
    let pipOpened = false;
    if (PipControlsManager.isSupported()) {
      try {
        const res = await pipControls.open({
          initialStatus: RECORDING_STATUS.RECORDING,
          sourceType: SOURCE_TYPES.SCREEN,
          theme: settings.theme,
        });
        if (res?.ok && pipControls.isOpen()) {
          pipControls.updateState(started);
          pipOpened = true;
        }
      } catch {
        pipOpened = false;
      }
    }

    if (pipOpened && cachedWin?.id) {
      setupView.classList.add('hidden');
      floatingView.classList.remove('hidden');
      try {
        await chrome.windows.update(cachedWin.id, { state: 'minimized' });
      } catch {
        await showCompactControlsWindow();
      }
    } else {
      await showCompactControlsWindow();
    }
  } catch (err) {
    recordingStarted = false;
    btnSelect.disabled = false;
    btnCancel.disabled = false;
    btnSelect.textContent = 'Select Entire Screen';
    showAlert(err?.message || 'Failed to start screen recording.', true);
    notifyStatusToBg({ status: RECORDING_STATUS.ERROR, error: err?.message || 'Failed to start screen recording.', elapsedMs: 0 });
  }
}

// Synchronous click handler preserves Chrome user activation directly into native picker
btnSelect.addEventListener('click', () => {
  if (!cachedTab) {
    showAlert('Screen selector window is still initializing. Please try again.', true);
    return;
  }
  showAlert('');
  btnSelect.disabled = true;
  btnSelect.textContent = 'Waiting for Chrome Picker...';

  const sources = effectiveSettings.systemAudioEnabled ? ['screen', 'audio'] : ['screen'];
  try {
    desktopRequestId = chrome.desktopCapture.chooseDesktopMedia(sources, cachedTab, handleChosenStream);
  } catch (err) {
    btnSelect.disabled = false;
    btnSelect.textContent = 'Select Entire Screen';
    showAlert(err?.message || 'Unable to launch Chrome native screen picker.', true);
  }
});

btnCancel.addEventListener('click', () => {
  cancelSelection('selector_cancelled');
});

btnAllowMic.addEventListener('click', async () => {
  try {
    await requestMicrophonePermissionDirect();
    effectiveSettings = { ...effectiveSettings, micEnabled: true };
    settings = await saveSettings({ micEnabled: true });
    chrome.runtime.sendMessage({ type: MSG.MIC_PERMISSION_UPDATED }, () => void chrome.runtime.lastError);
    await refreshMicSection();
  } catch (err) {
    await refreshMicSection();
    showAlert(
      `Microphone access was denied (${err?.name || 'Error'}: ${err?.message || 'blocked'}). Allow Microphone in Chrome site settings and click Retry Mic.`,
      true
    );
  }
});

toggleMic.addEventListener('change', async () => {
  const nextMic = Boolean(toggleMic.checked);
  effectiveSettings = { ...effectiveSettings, micEnabled: nextMic };
  settings = await saveSettings({ micEnabled: nextMic });
  await refreshMicSection();
  chrome.runtime.sendMessage({ type: MSG.SETTINGS_UPDATED }, () => void chrome.runtime.lastError);
});

toggleSys.addEventListener('change', async () => {
  const nextSys = Boolean(toggleSys.checked);
  effectiveSettings = { ...effectiveSettings, systemAudioEnabled: nextSys };
  settings = await saveSettings({ systemAudioEnabled: nextSys });
});

btnPinPip.addEventListener('click', async () => {
  try {
    const res = await pipControls.open({
      initialStatus: state.status,
      sourceType: SOURCE_TYPES.SCREEN,
      theme: settings.theme,
    });
    if (res?.ok) {
      pipControls.updateState(state);
      btnPinPip.classList.add('hidden');
      if (cachedWin?.id) {
        await chrome.windows.update(cachedWin.id, { state: 'minimized' });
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
    if (recordingStarted) {
      if (state.status === RECORDING_STATUS.SAVED && msg.payload.status === RECORDING_STATUS.READY) {
        return false;
      }
      renderFloatingState(msg.payload);
    }
  }
  return false;
});

window.addEventListener('beforeunload', () => {
  if (!recordingStarted && !cancelNotified) {
    cancelNotified = true;
    try {
      chrome.runtime.sendMessage(
        { type: MSG.SCREEN_SELECTOR_CANCEL, payload: { reason: 'window_closed' } },
        () => void chrome.runtime.lastError
      );
    } catch {
      // Ignore
    }
  }
});

async function init() {
  settings = await getSettings();
  applyTheme(settings.theme);

  cachedTab = await chrome.tabs.getCurrent().catch(() => null);
  cachedWin = await chrome.windows.getCurrent().catch(() => null);

  const cfgResp = await sendBg(MSG.SCREEN_SELECTOR_GET_CONFIG);
  effectiveSettings = {
    ...settings,
    ...(cfgResp?.config?.settings || {}),
    isGoogleMeet: Boolean(cfgResp?.config?.isGoogleMeet),
  };

  toggleSys.checked = Boolean(effectiveSettings.systemAudioEnabled);
  await refreshMicSection();
  await sendBg(MSG.HOST_READY);
}

init();
