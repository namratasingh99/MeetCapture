import {
  MSG,
  RECORDING_STATUS,
  SOURCE_TYPES,
  STATUS_LABELS,
  applyTheme,
  formatBytes,
  formatDateTime,
  formatDuration,
} from '../js/constants.js';
import {
  getAllRecordings,
  getSettings,
  saveSettings,
} from '../js/storage-manager.js';
import { downloadRecording } from '../js/download-manager.js';
import {
  getMicPermissionState,
  listMicrophones,
  requestMicrophonePermissionDirect,
} from '../js/mic-helper.js';
import { PipControlsManager } from '../js/pip-controls.js';
import { MeetCaptureRecorder } from '../js/recorder.js';

let settings = {};
let appState = { status: RECORDING_STATUS.READY, elapsedMs: 0, sizeBytes: 0 };
let selectedSource = SOURCE_TYPES.TAB;
let micPermission = 'prompt';
let stateSyncedAt = Date.now();
let localTick = null;
let cachedDashTabId = null;

const statusBadge = document.getElementById('dash-status-badge');
const statusLabel = document.getElementById('dash-status-label');
const meetBanner = document.getElementById('dash-meet-banner');
const meetInfo = document.getElementById('dash-meet-info');
const alertEl = document.getElementById('dash-alert');
const alertTitle = document.getElementById('dash-alert-title');
const alertMsg = document.getElementById('dash-alert-msg');
const savedEl = document.getElementById('dash-saved');
const savedTitle = document.getElementById('dash-saved-title');
const savedMeta = document.getElementById('dash-saved-meta');

const sourceCards = document.querySelectorAll('.dash-source-card');
const tabWrap = document.getElementById('dash-tab-wrap');
const tabSelect = document.getElementById('dash-tab-select');
const tabNote = document.getElementById('dash-tab-note');
const pickerInfo = document.getElementById('dash-picker-info');
const pickerText = document.getElementById('dash-picker-text');

const micStatus = document.getElementById('dash-mic-status');
const btnGrantMic = document.getElementById('dash-btn-grant-mic');
const toggleMic = document.getElementById('dash-toggle-mic');
const micSelectWrap = document.getElementById('dash-mic-select-wrap');
const micSelect = document.getElementById('dash-mic-select');
const sysAudioLabel = document.getElementById('dash-sys-audio-label');
const sysAudioSub = document.getElementById('dash-sys-audio-sub');
const toggleSys = document.getElementById('dash-toggle-sys');
const toggleBubble = document.getElementById('dash-toggle-bubble');
const bubbleSub = document.getElementById('dash-bubble-sub');

const qualitySel = document.getElementById('dash-quality');
const fpsSel = document.getElementById('dash-fps');
const formatSel = document.getElementById('dash-format');

const timerEl = document.getElementById('dash-timer');
const timerMeta = document.getElementById('dash-timer-meta');
const btnStart = document.getElementById('dash-btn-start');
const activeControls = document.getElementById('dash-active-controls');
const btnPause = document.getElementById('dash-btn-pause');
const btnResume = document.getElementById('dash-btn-resume');
const btnStop = document.getElementById('dash-btn-stop');
const btnRestorePip = document.getElementById('dash-btn-restore-pip');
const recentList = document.getElementById('dash-recent-list');

const pipControls = new PipControlsManager({
  onClose: () => updateRestorePipButton(),
  onOpen: () => updateRestorePipButton(),
});

const dashRecorder = new MeetCaptureRecorder({
  onStatusChange: (snapshot) => {
    try {
      chrome.runtime.sendMessage(
        { type: MSG.OFFSCREEN_STATUS_EVENT, payload: snapshot },
        () => void chrome.runtime.lastError
      );
    } catch {
      // Ignore
    }
    renderState(snapshot);
  },
});

function updateRestorePipButton() {
  if (!btnRestorePip) return;
  const active =
    appState.status === RECORDING_STATUS.RECORDING ||
    appState.status === RECORDING_STATUS.PAUSED;
  btnRestorePip.classList.toggle(
    'hidden',
    !active || !PipControlsManager.isSupported() || pipControls.isOpen()
  );
}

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

function isLocked() {
  return (
    appState.status === RECORDING_STATUS.RECORDING ||
    appState.status === RECORDING_STATUS.PAUSED ||
    appState.status === RECORDING_STATUS.PROCESSING ||
    appState.status === RECORDING_STATUS.WAITING_PERMISSION
  );
}

function applySource(source) {
  selectedSource = source;
  sourceCards.forEach((c) => c.classList.toggle('active', c.dataset.source === source));
  if (source === SOURCE_TYPES.TAB) {
    tabWrap.classList.remove('hidden');
    pickerInfo.classList.add('hidden');
    sysAudioLabel.textContent = 'Tab Audio';
    sysAudioSub.textContent = 'Capture audio from the selected Chrome tab';
    toggleSys.checked = Boolean(settings.tabAudioEnabled);
  } else if (source === SOURCE_TYPES.SCREEN) {
    tabWrap.classList.add('hidden');
    pickerInfo.classList.remove('hidden');
    pickerText.textContent = 'Chrome will open its native screen picker so you can select a monitor and optionally check "Share system audio".';
    sysAudioLabel.textContent = 'System Audio';
    sysAudioSub.textContent = 'Requires checking "Share audio" in Chrome\'s screen picker (where OS supports it)';
    toggleSys.checked = Boolean(settings.systemAudioEnabled);
  } else {
    tabWrap.classList.add('hidden');
    pickerInfo.classList.remove('hidden');
    pickerText.textContent = 'Chrome will open its native window picker so you can choose a specific application window.';
    sysAudioLabel.textContent = 'Window / System Audio';
    sysAudioSub.textContent = 'Captured only where supported by Chrome and your operating system';
    toggleSys.checked = Boolean(settings.systemAudioEnabled);
  }
  if (bubbleSub) {
    bubbleSub.textContent =
      source === SOURCE_TYPES.WINDOW
        ? 'Shown on Meet tabs only (will not appear in unrelated app windows)'
        : 'Show circular live self-view on Google Meet (captured in Tab & Screen recordings)';
  }
}

async function refreshTabs() {
  const resp = await sendBg(MSG.GET_TABS);
  if (!resp.ok || !Array.isArray(resp.tabs)) return;
  const prev = tabSelect.value;
  tabSelect.innerHTML = '';
  resp.tabs.forEach((t) => {
    const opt = document.createElement('option');
    opt.value = String(t.id);
    const prefix = t.isActiveMeetCall ? '[Google Meet] ' : t.isGoogleMeet ? '[Meet] ' : '';
    opt.textContent = `${prefix}${t.title}${!t.capturable ? ' (Protected Chrome Page)' : ''}`;
    opt.dataset.capturable = String(t.capturable);
    tabSelect.appendChild(opt);
  });
  if (prev && [...tabSelect.options].some((o) => o.value === prev)) {
    tabSelect.value = prev;
  } else {
    const pref = resp.tabs.find((t) => t.isActiveMeetCall) || resp.tabs.find((t) => t.capturable) || resp.tabs[0];
    if (pref) tabSelect.value = String(pref.id);
  }
  const opt = tabSelect.selectedOptions[0];
  tabNote.textContent =
    opt?.dataset.capturable === 'false'
      ? 'Protected Chrome pages cannot be captured. Choose a website or Google Meet tab.'
      : 'Selected tab continues recording even if you switch to other tabs.';
}

async function refreshMic() {
  micPermission = await getMicPermissionState();
  const devices = await listMicrophones();

  if (micPermission === 'granted') {
    btnGrantMic.classList.add('hidden');
    if (devices.length === 0) {
      micStatus.textContent = 'No microphone detected';
      toggleMic.checked = false;
      toggleMic.disabled = true;
      micSelectWrap.classList.add('hidden');
    } else {
      toggleMic.disabled = isLocked();
      toggleMic.checked = Boolean(settings.micEnabled);
      micSelect.innerHTML = '';
      devices.forEach((d) => {
        const opt = document.createElement('option');
        opt.value = d.deviceId;
        opt.textContent = d.label;
        micSelect.appendChild(opt);
      });
      if (settings.selectedMicId && [...micSelect.options].some((o) => o.value === settings.selectedMicId)) {
        micSelect.value = settings.selectedMicId;
      }
      micStatus.textContent = settings.micEnabled
        ? `Active: ${micSelect.selectedOptions[0]?.textContent || 'Default'}`
        : 'Permission granted (Disabled)';
      micSelectWrap.classList.toggle('hidden', !settings.micEnabled);
    }
  } else if (micPermission === 'denied') {
    toggleMic.checked = false;
    btnGrantMic.textContent = 'Retry Permission';
    btnGrantMic.classList.remove('hidden');
    micStatus.textContent = 'Denied. Allow microphone in Chrome site settings, then click Retry.';
    micSelectWrap.classList.add('hidden');
  } else {
    toggleMic.checked = false;
    btnGrantMic.textContent = 'Allow Microphone';
    btnGrantMic.classList.remove('hidden');
    micStatus.textContent = 'Permission needed to capture voice';
    micSelectWrap.classList.add('hidden');
  }
}

async function requestMicHere() {
  try {
    await requestMicrophonePermissionDirect();
    settings = await saveSettings({ micEnabled: true });
    await refreshMic();
    chrome.runtime.sendMessage({ type: MSG.MIC_PERMISSION_UPDATED }, () => void chrome.runtime.lastError);
  } catch (err) {
    renderState({
      error: `Microphone permission error: ${err.message}. Check Chrome site permissions if denied.`,
    });
    await refreshMic();
  }
}

async function refreshRecent() {
  const all = await getAllRecordings();
  if (all.length === 0) {
    recentList.innerHTML = '<p class="card-sub">No recordings saved yet.</p>';
    return;
  }
  recentList.innerHTML = '';
  all.slice(0, 5).forEach((rec) => {
    const row = document.createElement('div');
    row.className = 'recent-row';
    const info = document.createElement('div');
    info.className = 'recent-row-info';
    info.innerHTML = `<strong>${rec.filename}</strong><span>${rec.sourceLabel} • ${formatDuration(rec.durationMs)} • ${formatBytes(rec.sizeBytes)} • ${formatDateTime(rec.createdAt)}</span>`;

    const dl = document.createElement('button');
    dl.className = 'btn btn-secondary btn-sm';
    dl.textContent = 'Download';
    dl.addEventListener('click', () =>
      downloadRecording(rec.id, { saveAs: settings.saveAsPrompt }).catch((e) =>
        renderState({ error: e.message })
      )
    );
    row.appendChild(info);
    row.appendChild(dl);
    recentList.appendChild(row);
  });
}

function updateTimerText() {
  if (
    appState.status !== RECORDING_STATUS.RECORDING &&
    appState.status !== RECORDING_STATUS.PAUSED
  ) {
    timerEl.textContent = '00:00:00';
    timerMeta.textContent = 'Ready to record locally as WebM';
    return;
  }
  let ms = appState.elapsedMs || 0;
  if (appState.status === RECORDING_STATUS.RECORDING) {
    ms += Date.now() - stateSyncedAt;
  }
  timerEl.textContent = formatDuration(ms);
  timerMeta.textContent = `${formatBytes(appState.sizeBytes)} recorded • ${appState.chunkCount || 0} chunks stored in IndexedDB`;
}

function renderState(next) {
  appState = { ...appState, ...next };
  stateSyncedAt = Date.now();
  pipControls.updateState(appState);
  updateRestorePipButton();
  const st = appState.status || RECORDING_STATUS.READY;
  statusBadge.className = `status-badge status-${st}`;
  statusLabel.textContent = STATUS_LABELS[st] || st;

  const locked = isLocked();
  sourceCards.forEach((c) => (c.disabled = locked));
  tabSelect.disabled = locked;
  toggleMic.disabled = locked;
  micSelect.disabled = locked;
  toggleSys.disabled = locked;
  qualitySel.disabled = locked;
  fpsSel.disabled = locked;
  formatSel.disabled = locked;

  if (locked && appState.sourceType) {
    applySource(appState.sourceType);
  }

  const showMeet =
    Boolean(settings.detectGoogleMeet) &&
    Boolean(appState.detectedMeetTab) &&
    !appState.meetBannerDismissed &&
    !locked;
  meetBanner.classList.toggle('hidden', !showMeet);
  if (showMeet) {
    meetInfo.textContent = appState.detectedMeetTab.title || appState.detectedMeetTab.url;
  }

  if (appState.error) {
    alertEl.classList.remove('hidden', 'is-notice');
    alertTitle.textContent = 'Recording Error';
    alertMsg.textContent = appState.error;
  } else if (appState.notice || (appState.warnings?.length > 0 && st === RECORDING_STATUS.RECORDING)) {
    alertEl.classList.remove('hidden');
    alertEl.classList.add('is-notice');
    alertTitle.textContent = st === RECORDING_STATUS.READY ? 'Sharing Not Started' : 'Notice';
    alertMsg.textContent = appState.notice || appState.warnings[appState.warnings.length - 1];
  } else {
    alertEl.classList.add('hidden');
  }

  if (st === RECORDING_STATUS.SAVED && appState.savedRecording) {
    savedEl.classList.remove('hidden');
    savedTitle.textContent = `Saved: ${appState.savedRecording.filename}`;
    savedMeta.textContent = `${formatDuration(appState.savedRecording.durationMs)} • ${formatBytes(appState.savedRecording.sizeBytes)}`;
  } else {
    savedEl.classList.add('hidden');
  }

  if (st === RECORDING_STATUS.RECORDING) {
    btnStart.classList.add('hidden');
    activeControls.classList.remove('hidden');
    btnPause.classList.remove('hidden');
    btnResume.classList.add('hidden');
  } else if (st === RECORDING_STATUS.PAUSED) {
    btnStart.classList.add('hidden');
    activeControls.classList.remove('hidden');
    btnPause.classList.add('hidden');
    btnResume.classList.remove('hidden');
  } else if (st === RECORDING_STATUS.PROCESSING || st === RECORDING_STATUS.WAITING_PERMISSION) {
    btnStart.classList.remove('hidden');
    btnStart.disabled = true;
    btnStart.textContent =
      st === RECORDING_STATUS.WAITING_PERMISSION ? 'Waiting for permission...' : 'Finalizing WebM...';
    activeControls.classList.add('hidden');
  } else {
    btnStart.classList.remove('hidden');
    btnStart.disabled = false;
    btnStart.textContent = 'Start Recording';
    activeControls.classList.add('hidden');
  }

  updateTimerText();
  if (localTick) clearInterval(localTick);
  if (st === RECORDING_STATUS.RECORDING) {
    localTick = setInterval(updateTimerText, 250);
  }
}

async function start(sourceType, targetTabId = null) {
  // Do NOT open any extra window before Chrome's native sharing picker
  if (cachedDashTabId === null) {
    try {
      const tab = await chrome.tabs.getCurrent();
      cachedDashTabId = tab?.id ?? null;
    } catch {
      cachedDashTabId = null;
    }
  }

  const resp = await sendBg(MSG.START_RECORDING, {
    sourceType,
    targetTabId,
    fromDashboard: Boolean(cachedDashTabId),
    hostTabId: cachedDashTabId,
    settingsOverride: {
      videoQuality: qualitySel.value,
      frameRate: Number(fpsSel.value),
      videoFormat: formatSel.value,
      micEnabled:
        micPermission === 'granted' ? toggleMic.checked : Boolean(settings.micEnabled),
      selectedMicId: micSelect.value || settings.selectedMicId,
      tabAudioEnabled: sourceType === SOURCE_TYPES.TAB ? toggleSys.checked : settings.tabAudioEnabled,
      systemAudioEnabled: sourceType !== SOURCE_TYPES.TAB ? toggleSys.checked : settings.systemAudioEnabled,
    },
  });

  if (!resp.ok) {
    if (!resp.cancelled && resp.error) {
      renderState({ error: resp.error, status: RECORDING_STATUS.ERROR, elapsedMs: 0 });
    }
    return;
  }

  // Open Always-on-Top Document PiP ONLY after MediaRecorder is genuinely recording
  if (
    resp.state?.status === RECORDING_STATUS.RECORDING &&
    PipControlsManager.isSupported() &&
    !pipControls.isOpen()
  ) {
    try {
      await pipControls.open({
        initialStatus: RECORDING_STATUS.RECORDING,
        sourceType,
        theme: settings.theme,
      });
      pipControls.updateState(resp.state);
    } catch {
      // If >5s picker wait expired transient user activation, service worker opens fallback floating window
    }
  }
}

sourceCards.forEach((c) =>
  c.addEventListener('click', async () => {
    if (isLocked()) return;
    applySource(c.dataset.source);
    settings = await saveSettings({ defaultSource: selectedSource });
  })
);

document.getElementById('dash-refresh-tabs').addEventListener('click', refreshTabs);
btnGrantMic.addEventListener('click', requestMicHere);
toggleMic.addEventListener('change', async () => {
  if (toggleMic.checked && micPermission !== 'granted') {
    toggleMic.checked = false;
    await requestMicHere();
    return;
  }
  settings = await saveSettings({ micEnabled: toggleMic.checked });
  await refreshMic();
});
micSelect.addEventListener('change', async () => {
  settings = await saveSettings({ selectedMicId: micSelect.value });
});
toggleSys.addEventListener('change', async () => {
  if (selectedSource === SOURCE_TYPES.TAB) {
    settings = await saveSettings({ tabAudioEnabled: toggleSys.checked });
  } else {
    settings = await saveSettings({ systemAudioEnabled: toggleSys.checked });
  }
});
toggleBubble.addEventListener('change', async () => {
  settings = await saveSettings({ cameraBubbleEnabled: toggleBubble.checked });
  sendBg(MSG.SET_CAMERA_BUBBLE, { enabled: toggleBubble.checked });
});
qualitySel.addEventListener('change', () => saveSettings({ videoQuality: qualitySel.value }));
fpsSel.addEventListener('change', () => saveSettings({ frameRate: Number(fpsSel.value) }));
formatSel.addEventListener('change', () => saveSettings({ videoFormat: formatSel.value }));

btnStart.addEventListener('click', () =>
  start(selectedSource, selectedSource === SOURCE_TYPES.TAB ? Number(tabSelect.value) || null : null)
);
btnPause.addEventListener('click', () => sendBg(MSG.PAUSE_RECORDING));
btnResume.addEventListener('click', () => sendBg(MSG.RESUME_RECORDING));
btnStop.addEventListener('click', () => sendBg(MSG.STOP_RECORDING));
btnRestorePip.addEventListener('click', async () => {
  await pipControls.open({
    initialStatus: appState.status,
    sourceType: appState.sourceType,
    theme: settings.theme,
  });
  pipControls.updateState(appState);
});
document.getElementById('dash-alert-close').addEventListener('click', () => sendBg(MSG.CLEAR_ERROR));
document.getElementById('dash-dismiss-meet').addEventListener('click', () => sendBg(MSG.DISMISS_MEET_BANNER));
document.getElementById('dash-record-meet-tab').addEventListener('click', () => {
  if (appState.detectedMeetTab) {
    applySource(SOURCE_TYPES.TAB);
    start(SOURCE_TYPES.TAB, appState.detectedMeetTab.id);
  }
});
document.getElementById('dash-record-meet-screen').addEventListener('click', () => {
  applySource(SOURCE_TYPES.SCREEN);
  start(SOURCE_TYPES.SCREEN);
});
document.getElementById('dash-download-saved').addEventListener('click', () => {
  if (appState.savedRecording?.id) {
    downloadRecording(appState.savedRecording.id, { saveAs: settings.saveAsPrompt }).catch((e) =>
      renderState({ error: e.message })
    );
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg?.type) return false;
  if (msg.type === MSG.HOST_START) {
    dashRecorder
      .start(msg.payload)
      .then((snap) => sendResponse({ ok: true, state: snap }))
      .catch((err) =>
        sendResponse({ ok: false, error: err?.message || 'Failed to start recording.' })
      );
    return true;
  }
  if (msg.type === MSG.HOST_PAUSE) {
    sendResponse({ ok: true, state: dashRecorder.pause() });
    return false;
  }
  if (msg.type === MSG.HOST_RESUME) {
    sendResponse({ ok: true, state: dashRecorder.resume() });
    return false;
  }
  if (msg.type === MSG.HOST_STOP) {
    dashRecorder
      .stop(msg.payload?.reason || 'user_stop')
      .then((snap) => sendResponse({ ok: true, state: snap }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'Failed to stop.' }));
    return true;
  }
  if (msg.type === MSG.HOST_GET_STATUS) {
    sendResponse({ ok: true, state: dashRecorder.getStateSnapshot() });
    return false;
  }
  if (msg.type === MSG.STATE_UPDATED && msg.payload) renderState(msg.payload);
  if (msg.type === MSG.RECORDINGS_CHANGED) refreshRecent();
  if (msg.type === MSG.MIC_PERMISSION_UPDATED) refreshMic();
  return false;
});

async function init() {
  try {
    const tab = await chrome.tabs.getCurrent();
    cachedDashTabId = tab?.id ?? null;
  } catch {
    cachedDashTabId = null;
  }
  settings = await getSettings();
  applyTheme(settings.theme);
  qualitySel.value = settings.videoQuality || '1080p';
  fpsSel.value = String(settings.frameRate || 30);
  formatSel.value = settings.videoFormat || 'auto';
  toggleBubble.checked = Boolean(settings.cameraBubbleEnabled);
  applySource(settings.defaultSource || SOURCE_TYPES.TAB);

  await Promise.all([refreshTabs(), refreshMic(), refreshRecent()]);
  const resp = await sendBg(MSG.GET_STATE);
  if (resp.ok && resp.state) renderState(resp.state);
}

init();
