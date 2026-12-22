import {
  MSG,
  RECORDING_STATUS,
  SOURCE_TYPES,
  STATUS_LABELS,
  applyTheme,
  formatBytes,
  formatDateTime,
  formatDuration,
  getSupportedMimeTypes,
} from '../js/constants.js';
import {
  deleteRecording,
  getAllRecordings,
  getSettings,
  saveSettings,
} from '../js/storage-manager.js';
import { downloadRecording } from '../js/download-manager.js';
import { getMicPermissionState, listMicrophones } from '../js/mic-helper.js';

// State
let settings = {};
let appState = {
  status: RECORDING_STATUS.READY,
  elapsedMs: 0,
  sizeBytes: 0,
};
let selectedSource = SOURCE_TYPES.TAB;
let selectedTabId = null;
let micPermission = 'prompt';
let localTimerTick = null;
let stateSyncedAt = Date.now();

// DOM references
const statusBadge = document.getElementById('status-badge');
const statusLabel = document.getElementById('status-label');
const meetBanner = document.getElementById('meet-banner');
const meetTabName = document.getElementById('meet-tab-name');
const alertBox = document.getElementById('alert-box');
const alertTitle = document.getElementById('alert-title');
const alertMessage = document.getElementById('alert-message');
const recCountPill = document.getElementById('rec-count-pill');

const sourceCards = document.querySelectorAll('.source-card');
const tabSelectorWrap = document.getElementById('tab-selector-wrap');
const pickerNoteWrap = document.getElementById('picker-note-wrap');
const pickerNote = document.getElementById('picker-note');
const tabSelect = document.getElementById('tab-select');
const tabCaptureNote = document.getElementById('tab-capture-note');

const toggleMic = document.getElementById('toggle-mic');
const btnMicGrant = document.getElementById('btn-mic-grant');
const micStatusText = document.getElementById('mic-status-text');
const micDeviceRow = document.getElementById('mic-device-row');
const micSelect = document.getElementById('mic-select');
const toggleSourceAudio = document.getElementById('toggle-source-audio');
const sourceAudioLabel = document.getElementById('source-audio-label');
const sourceAudioSub = document.getElementById('source-audio-sub');
const toggleCameraBubble = document.getElementById('toggle-camera-bubble');
const cameraBubbleSub = document.getElementById('camera-bubble-sub');
const audioLivePills = document.getElementById('audio-live-pills');

const quickQuality = document.getElementById('quick-quality');
const quickFps = document.getElementById('quick-fps');
const quickFormat = document.getElementById('quick-format');

const timerDisplay = document.getElementById('timer-display');
const timerSub = document.getElementById('timer-sub');
const btnStart = document.getElementById('btn-start');
const activeControls = document.getElementById('active-controls');
const btnPause = document.getElementById('btn-pause');
const btnResume = document.getElementById('btn-resume');
const btnStop = document.getElementById('btn-stop');

const popupRecordingsList = document.getElementById('popup-recordings-list');

// Quick settings inputs
const settingDetectMeet = document.getElementById('setting-detect-meet');
const settingAutoDownload = document.getElementById('setting-auto-download');
const settingSaveAs = document.getElementById('setting-save-as');
const settingNotifications = document.getElementById('setting-notifications');
const settingTheme = document.getElementById('setting-theme');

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

function openPage(path) {
  sendBg(MSG.OPEN_PAGE, { path });
}

function switchView(viewName) {
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    const active = btn.dataset.view === viewName;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll('.view').forEach((view) => {
    view.classList.toggle('active', view.id === `view-${viewName}`);
  });
  if (viewName === 'recordings') {
    refreshRecordingsList();
  }
}

function applySourceUI(sourceType) {
  selectedSource = sourceType;
  sourceCards.forEach((card) => {
    card.classList.toggle('active', card.dataset.source === sourceType);
  });

  if (sourceType === SOURCE_TYPES.TAB) {
    tabSelectorWrap.classList.remove('hidden');
    pickerNoteWrap.classList.add('hidden');
    sourceAudioLabel.textContent = 'Tab Audio';
    sourceAudioSub.textContent = 'Record audio playing inside the selected tab';
    toggleSourceAudio.checked = Boolean(settings.tabAudioEnabled);
  } else if (sourceType === SOURCE_TYPES.SCREEN) {
    tabSelectorWrap.classList.add('hidden');
    pickerNoteWrap.classList.remove('hidden');
    pickerNote.textContent =
      'Opens Chrome\'s native screen picker. Select a monitor and check "Share system audio" if available on your OS.';
    sourceAudioLabel.textContent = 'System Audio';
    sourceAudioSub.textContent = 'Depends on OS support & checking "Share audio" in picker';
    toggleSourceAudio.checked = Boolean(settings.systemAudioEnabled);
  } else {
    tabSelectorWrap.classList.add('hidden');
    pickerNoteWrap.classList.remove('hidden');
    pickerNote.textContent =
      'Opens Chrome\'s native window picker. Select an application window to record.';
    sourceAudioLabel.textContent = 'Window / System Audio';
    sourceAudioSub.textContent = 'Available only where supported by Chrome and your OS';
    toggleSourceAudio.checked = Boolean(settings.systemAudioEnabled);
  }
  if (cameraBubbleSub) {
    cameraBubbleSub.textContent =
      sourceType === SOURCE_TYPES.WINDOW
        ? 'Shown on Meet tabs (not in unrelated app windows)'
        : 'Circular self-view on Meet (captured in Tab/Screen)';
  }
  renderAudioPills();
}

function renderAudioPills() {
  const micOn = Boolean(settings.micEnabled) && micPermission === 'granted';
  const sysOn =
    selectedSource === SOURCE_TYPES.TAB
      ? Boolean(settings.tabAudioEnabled)
      : Boolean(settings.systemAudioEnabled);

  audioLivePills.innerHTML = `
    <span class="mini-pill ${micOn ? 'on' : ''}">Mic ${micOn ? 'ON' : 'OFF'}</span>
    <span class="mini-pill ${sysOn ? 'on' : ''}">${selectedSource === 'tab' ? 'Tab' : 'Sys'} ${sysOn ? 'ON' : 'OFF'}</span>
  `;
}

async function refreshMicStatus() {
  micPermission = await getMicPermissionState();
  const devices = await listMicrophones();

  if (micPermission === 'granted') {
    btnMicGrant.classList.add('hidden');
    if (devices.length === 0) {
      micStatusText.textContent = 'No microphone hardware detected';
      toggleMic.checked = false;
      toggleMic.disabled = true;
      micDeviceRow.classList.add('hidden');
    } else {
      toggleMic.disabled = isRecordingActive();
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
      const activeLabel = micSelect.selectedOptions[0]?.textContent || 'Default Microphone';
      micStatusText.textContent = settings.micEnabled ? activeLabel : 'Permission granted (Off)';
      micDeviceRow.classList.toggle('hidden', !settings.micEnabled);
    }
  } else if (micPermission === 'denied') {
    toggleMic.checked = false;
    btnMicGrant.textContent = 'Retry Mic';
    btnMicGrant.classList.remove('hidden');
    micStatusText.textContent = 'Permission denied — click Retry Mic to enable';
    micDeviceRow.classList.add('hidden');
  } else {
    toggleMic.checked = false;
    btnMicGrant.textContent = 'Allow Mic';
    btnMicGrant.classList.remove('hidden');
    micStatusText.textContent = 'Permission required when turning mic on';
    micDeviceRow.classList.add('hidden');
  }

  renderAudioPills();
}

async function refreshTabsList() {
  const resp = await sendBg(MSG.GET_TABS);
  if (!resp.ok || !Array.isArray(resp.tabs)) return;

  const previous = tabSelect.value || selectedTabId;
  tabSelect.innerHTML = '';

  if (resp.tabs.length === 0) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = 'No open browser tabs found';
    tabSelect.appendChild(opt);
    return;
  }

  resp.tabs.forEach((tab) => {
    const opt = document.createElement('option');
    opt.value = String(tab.id);
    const prefix = tab.isActiveMeetCall
      ? '[Google Meet] '
      : tab.isGoogleMeet
        ? '[Meet] '
        : tab.audible
          ? '[Audio] '
          : '';
    const suffix = !tab.capturable ? ' (Protected)' : tab.active ? ' (Current)' : '';
    opt.textContent = `${prefix}${tab.title.slice(0, 48)}${suffix}`;
    opt.dataset.capturable = String(tab.capturable);
    tabSelect.appendChild(opt);
  });

  if (previous && [...tabSelect.options].some((o) => o.value === String(previous))) {
    tabSelect.value = String(previous);
  } else {
    // Prefer Meet tab or active capturable tab
    const preferred =
      resp.tabs.find((t) => t.isActiveMeetCall && t.capturable) ||
      resp.tabs.find((t) => t.active && t.capturable) ||
      resp.tabs.find((t) => t.capturable) ||
      resp.tabs[0];
    if (preferred) {
      tabSelect.value = String(preferred.id);
    }
  }
  selectedTabId = tabSelect.value ? Number(tabSelect.value) : null;
  updateSelectedTabNote();
}

function updateSelectedTabNote() {
  const selectedOpt = tabSelect.selectedOptions[0];
  if (selectedOpt && selectedOpt.dataset.capturable === 'false') {
    tabCaptureNote.textContent =
      'Protected Chrome pages cannot be recorded. Select a webpage or Google Meet tab.';
    tabCaptureNote.style.color = 'var(--danger)';
  } else {
    tabCaptureNote.textContent =
      'Captures the selected tab and continues recording even if you switch tabs.';
    tabCaptureNote.style.color = '';
  }
}

function isRecordingActive() {
  return (
    appState.status === RECORDING_STATUS.RECORDING ||
    appState.status === RECORDING_STATUS.PAUSED ||
    appState.status === RECORDING_STATUS.PROCESSING ||
    appState.status === RECORDING_STATUS.WAITING_PERMISSION
  );
}

function renderState(nextState) {
  appState = { ...appState, ...nextState };
  stateSyncedAt = Date.now();

  const status = appState.status || RECORDING_STATUS.READY;
  statusBadge.className = `status-badge status-${status}`;
  statusLabel.textContent = STATUS_LABELS[status] || status;

  // Lock source/settings during recording so selected source never changes mid-session
  const locked = isRecordingActive();
  sourceCards.forEach((c) => {
    c.disabled = locked;
  });
  tabSelect.disabled = locked;
  toggleSourceAudio.disabled = locked;
  toggleMic.disabled = locked;
  micSelect.disabled = locked;
  quickQuality.disabled = locked;
  quickFps.disabled = locked;
  quickFormat.disabled = locked;

  // Lock source card selection to active recording source while recording
  if (locked && appState.sourceType) {
    applySourceUI(appState.sourceType);
  }

  // Google Meet Detection Banner
  const showMeet =
    Boolean(settings.detectGoogleMeet) &&
    Boolean(appState.detectedMeetTab) &&
    !appState.meetBannerDismissed &&
    !locked;
  meetBanner.classList.toggle('hidden', !showMeet);
  if (showMeet && appState.detectedMeetTab) {
    meetTabName.textContent = appState.detectedMeetTab.title || appState.detectedMeetTab.url;
  }

  // Error / Notice Banner
  if (appState.error) {
    alertBox.classList.remove('hidden', 'is-notice');
    alertTitle.textContent = 'Recording Error';
    alertMessage.textContent = appState.error;
  } else if (appState.notice || (appState.warnings && appState.warnings.length > 0 && status === RECORDING_STATUS.RECORDING)) {
    alertBox.classList.remove('hidden');
    alertBox.classList.add('is-notice');
    alertTitle.textContent = status === RECORDING_STATUS.READY ? 'Sharing Not Started' : 'Audio / Capture Notice';
    alertMessage.textContent = appState.notice || appState.warnings[appState.warnings.length - 1];
  } else {
    alertBox.classList.add('hidden');
  }

  // Buttons & Timer
  if (status === RECORDING_STATUS.RECORDING) {
    btnStart.classList.add('hidden');
    activeControls.classList.remove('hidden');
    btnPause.classList.remove('hidden');
    btnResume.classList.add('hidden');
    btnStop.disabled = false;
  } else if (status === RECORDING_STATUS.PAUSED) {
    btnStart.classList.add('hidden');
    activeControls.classList.remove('hidden');
    btnPause.classList.add('hidden');
    btnResume.classList.remove('hidden');
    btnStop.disabled = false;
  } else if (status === RECORDING_STATUS.PROCESSING || status === RECORDING_STATUS.WAITING_PERMISSION) {
    btnStart.classList.remove('hidden');
    btnStart.disabled = true;
    btnStart.textContent =
      status === RECORDING_STATUS.WAITING_PERMISSION ? 'Waiting for permission...' : 'Finalizing WebM...';
    activeControls.classList.add('hidden');
  } else {
    btnStart.classList.remove('hidden');
    btnStart.disabled = false;
    btnStart.innerHTML = '<span class="rec-dot"></span> Start Recording';
    activeControls.classList.add('hidden');
  }

  updateTimerDisplay();
  startOrStopLocalTick();
}

function updateTimerDisplay() {
  if (
    appState.status !== RECORDING_STATUS.RECORDING &&
    appState.status !== RECORDING_STATUS.PAUSED
  ) {
    timerDisplay.textContent = '00:00:00';
    timerSub.textContent = `Stored locally • ${quickFormat.selectedOptions[0]?.textContent || 'WebM'}`;
    return;
  }

  let ms = appState.elapsedMs || 0;
  if (appState.status === RECORDING_STATUS.RECORDING) {
    ms += Date.now() - stateSyncedAt;
  }
  timerDisplay.textContent = formatDuration(ms);

  const channels = [];
  if (appState.hasSystemAudio) channels.push(appState.sourceType === 'tab' ? 'Tab Audio' : 'Sys Audio');
  if (appState.hasMicAudio) channels.push('Mic');
  const audioDesc = channels.length > 0 ? channels.join(' + ') : 'Video Only';
  timerSub.textContent = `${formatBytes(appState.sizeBytes)} • ${audioDesc}`;
}

function startOrStopLocalTick() {
  if (localTimerTick) {
    clearInterval(localTimerTick);
    localTimerTick = null;
  }
  if (appState.status === RECORDING_STATUS.RECORDING) {
    localTimerTick = setInterval(updateTimerDisplay, 250);
  }
}

async function refreshRecordingsList() {
  const recordings = await getAllRecordings();
  recCountPill.textContent = String(recordings.length);

  if (recordings.length === 0) {
    popupRecordingsList.innerHTML = `
      <div class="empty-state">
        <strong>No recordings yet</strong>
        <p style="margin:6px 0 0;color:var(--text-muted);">
          Start recording a Google Meet call, Chrome tab, window, or entire screen.
        </p>
      </div>
    `;
    return;
  }

  popupRecordingsList.innerHTML = '';
  recordings.slice(0, 10).forEach((rec) => {
    const item = document.createElement('div');
    item.className = 'rec-item';

    const top = document.createElement('div');
    top.className = 'rec-item-top';

    const info = document.createElement('div');
    info.style.minWidth = '0';
    const title = document.createElement('div');
    title.className = 'rec-title';
    title.textContent = rec.filename || rec.title;
    const meta = document.createElement('div');
    meta.className = 'rec-meta';
    meta.textContent = `${rec.sourceLabel || rec.sourceType} • ${formatDuration(rec.durationMs)} • ${formatBytes(rec.sizeBytes)} • ${formatDateTime(rec.createdAt)}`;
    info.appendChild(title);
    info.appendChild(meta);

    top.appendChild(info);

    const actions = document.createElement('div');
    actions.className = 'rec-actions';

    const dlBtn = document.createElement('button');
    dlBtn.className = 'btn btn-primary btn-sm';
    dlBtn.textContent = 'Download';
    dlBtn.addEventListener('click', async () => {
      dlBtn.disabled = true;
      dlBtn.textContent = 'Saving...';
      try {
        await downloadRecording(rec.id, { saveAs: settings.saveAsPrompt });
      } catch (err) {
        renderState({ error: err.message });
      } finally {
        dlBtn.disabled = false;
        dlBtn.textContent = 'Download';
      }
    });

    const previewBtn = document.createElement('button');
    previewBtn.className = 'btn btn-secondary btn-sm';
    previewBtn.textContent = 'Preview';
    previewBtn.addEventListener('click', () => {
      openPage(`recordings/recordings.html?id=${encodeURIComponent(rec.id)}`);
    });

    const delBtn = document.createElement('button');
    delBtn.className = 'btn btn-ghost btn-sm';
    delBtn.textContent = 'Delete';
    delBtn.style.color = 'var(--danger)';
    delBtn.addEventListener('click', async () => {
      await deleteRecording(rec.id);
      sendBg(MSG.RECORDING_DELETED, { recordingId: rec.id });
      await refreshRecordingsList();
    });

    actions.appendChild(dlBtn);
    actions.appendChild(previewBtn);
    actions.appendChild(delBtn);

    item.appendChild(top);
    item.appendChild(actions);
    popupRecordingsList.appendChild(item);
  });
}

function hydrateSettingsUI() {
  applyTheme(settings.theme);

  quickQuality.value = settings.videoQuality || '1080p';
  quickFps.value = String(settings.frameRate || 30);

  // Filter supported formats nicely
  const supported = getSupportedMimeTypes();
  const vp9Ok = supported.find((s) => s.key === 'vp9')?.supported;
  const vp8Ok = supported.find((s) => s.key === 'vp8')?.supported;
  quickFormat.querySelector('option[value="vp9"]').disabled = !vp9Ok;
  quickFormat.querySelector('option[value="vp8"]').disabled = !vp8Ok;
  quickFormat.value = settings.videoFormat || 'auto';

  settingDetectMeet.checked = Boolean(settings.detectGoogleMeet);
  toggleCameraBubble.checked = Boolean(settings.cameraBubbleEnabled);
  settingAutoDownload.checked = Boolean(settings.autoDownload);
  settingSaveAs.checked = Boolean(settings.saveAsPrompt);
  settingNotifications.checked = Boolean(settings.notificationsEnabled);
  settingTheme.value = settings.theme || 'dark';
}

async function startCapture({ sourceType, targetTabId = null }) {
  // For Chrome Tab, try acquiring chrome.tabCapture streamId directly in the popup's
  // activeTab gesture context so no desktop-sharing picker or screen-sharing bar is shown.
  let tabStreamId = null;
  if (sourceType === SOURCE_TYPES.TAB && targetTabId && chrome.tabCapture?.getMediaStreamId) {
    try {
      tabStreamId = await new Promise((resolve) => {
        chrome.tabCapture.getMediaStreamId({ targetTabId }, (streamId) => {
          if (chrome.runtime.lastError || !streamId) {
            resolve(null);
            return;
          }
          resolve(streamId);
        });
      });
    } catch {
      tabStreamId = null;
    }
  }

  const resp = await sendBg(MSG.START_RECORDING, {
    sourceType,
    targetTabId,
    tabStreamId,
    settingsOverride: {
      videoQuality: quickQuality.value,
      frameRate: Number(quickFps.value),
      videoFormat: quickFormat.value,
      micEnabled:
        micPermission === 'granted' ? toggleMic.checked : Boolean(settings.micEnabled),
      selectedMicId: micSelect.value || settings.selectedMicId,
      tabAudioEnabled:
        sourceType === SOURCE_TYPES.TAB ? toggleSourceAudio.checked : settings.tabAudioEnabled,
      systemAudioEnabled:
        sourceType !== SOURCE_TYPES.TAB ? toggleSourceAudio.checked : settings.systemAudioEnabled,
    },
  });
  if (!resp.ok && !resp.cancelled && resp.error) {
    renderState({ error: resp.error, status: RECORDING_STATUS.ERROR });
  }
}

// Event Wiring
document.querySelectorAll('.nav-tab').forEach((btn) => {
  btn.addEventListener('click', () => switchView(btn.dataset.view));
});

sourceCards.forEach((card) => {
  card.addEventListener('click', async () => {
    if (isRecordingActive()) return;
    applySourceUI(card.dataset.source);
    settings = await saveSettings({ defaultSource: selectedSource });
  });
});

tabSelect.addEventListener('change', () => {
  selectedTabId = tabSelect.value ? Number(tabSelect.value) : null;
  updateSelectedTabNote();
});

document.getElementById('btn-refresh-tabs').addEventListener('click', refreshTabsList);

btnMicGrant.addEventListener('click', () => {
  openPage('settings/settings.html?requestMic=1');
});

toggleMic.addEventListener('change', async () => {
  if (toggleMic.checked && micPermission !== 'granted') {
    toggleMic.checked = false;
    // Open visible extension settings tab to request microphone safely
    openPage('settings/settings.html?requestMic=1');
    return;
  }
  settings = await saveSettings({ micEnabled: toggleMic.checked });
  micDeviceRow.classList.toggle('hidden', !toggleMic.checked || micPermission !== 'granted');
  micStatusText.textContent = toggleMic.checked
    ? micSelect.selectedOptions[0]?.textContent || 'Microphone Active'
    : 'Permission granted (Off)';
  renderAudioPills();
});

micSelect.addEventListener('change', async () => {
  settings = await saveSettings({ selectedMicId: micSelect.value });
  if (toggleMic.checked) {
    micStatusText.textContent = micSelect.selectedOptions[0]?.textContent || 'Microphone Active';
  }
});

toggleSourceAudio.addEventListener('change', async () => {
  if (selectedSource === SOURCE_TYPES.TAB) {
    settings = await saveSettings({ tabAudioEnabled: toggleSourceAudio.checked });
  } else {
    settings = await saveSettings({ systemAudioEnabled: toggleSourceAudio.checked });
  }
  renderAudioPills();
});

toggleCameraBubble.addEventListener('change', async () => {
  settings = await saveSettings({ cameraBubbleEnabled: toggleCameraBubble.checked });
  sendBg(MSG.SET_CAMERA_BUBBLE, { enabled: toggleCameraBubble.checked });
});

quickQuality.addEventListener('change', async () => {
  settings = await saveSettings({ videoQuality: quickQuality.value });
});
quickFps.addEventListener('change', async () => {
  settings = await saveSettings({ frameRate: Number(quickFps.value) });
});
quickFormat.addEventListener('change', async () => {
  settings = await saveSettings({ videoFormat: quickFormat.value });
  updateTimerDisplay();
});

btnStart.addEventListener('click', () => {
  startCapture({
    sourceType: selectedSource,
    targetTabId: selectedSource === SOURCE_TYPES.TAB ? selectedTabId : null,
  });
});

btnPause.addEventListener('click', () => sendBg(MSG.PAUSE_RECORDING));
btnResume.addEventListener('click', () => sendBg(MSG.RESUME_RECORDING));
btnStop.addEventListener('click', () => sendBg(MSG.STOP_RECORDING));

document.getElementById('btn-clear-alert').addEventListener('click', () => {
  sendBg(MSG.CLEAR_ERROR);
});

document.getElementById('btn-dismiss-meet').addEventListener('click', () => {
  sendBg(MSG.DISMISS_MEET_BANNER);
});

document.getElementById('btn-record-meet-tab').addEventListener('click', () => {
  if (appState.detectedMeetTab) {
    applySourceUI(SOURCE_TYPES.TAB);
    startCapture({ sourceType: SOURCE_TYPES.TAB, targetTabId: appState.detectedMeetTab.id });
  }
});

document.getElementById('btn-record-meet-screen').addEventListener('click', () => {
  applySourceUI(SOURCE_TYPES.SCREEN);
  startCapture({ sourceType: SOURCE_TYPES.SCREEN });
});

document.getElementById('btn-open-dashboard').addEventListener('click', () => {
  openPage('dashboard/dashboard.html');
});
document.getElementById('btn-open-recordings-page').addEventListener('click', () => {
  openPage('recordings/recordings.html');
});
document.getElementById('btn-open-settings-page').addEventListener('click', () => {
  openPage('settings/settings.html');
});
document.getElementById('btn-full-settings').addEventListener('click', () => {
  openPage('settings/settings.html');
});
document.getElementById('btn-about-dashboard').addEventListener('click', () => {
  openPage('dashboard/dashboard.html');
});
document.getElementById('btn-about-library').addEventListener('click', () => {
  openPage('recordings/recordings.html');
});

// Quick Settings toggles
settingDetectMeet.addEventListener('change', async () => {
  settings = await saveSettings({ detectGoogleMeet: settingDetectMeet.checked });
  sendBg(MSG.SETTINGS_UPDATED);
});
settingAutoDownload.addEventListener('change', async () => {
  settings = await saveSettings({ autoDownload: settingAutoDownload.checked });
});
settingSaveAs.addEventListener('change', async () => {
  settings = await saveSettings({ saveAsPrompt: settingSaveAs.checked });
});
settingNotifications.addEventListener('change', async () => {
  settings = await saveSettings({ notificationsEnabled: settingNotifications.checked });
});
settingTheme.addEventListener('change', async () => {
  settings = await saveSettings({ theme: settingTheme.value });
  applyTheme(settings.theme);
});

// Live message updates from background worker
chrome.runtime.onMessage.addListener((message) => {
  if (!message || !message.type) return;
  if (message.type === MSG.STATE_UPDATED && message.payload) {
    renderState(message.payload);
  } else if (message.type === MSG.RECORDINGS_CHANGED) {
    refreshRecordingsList();
  } else if (message.type === MSG.MIC_PERMISSION_UPDATED) {
    refreshMicStatus();
  }
});

// Initialize
async function init() {
  settings = await getSettings();
  hydrateSettingsUI();
  applySourceUI(settings.defaultSource || SOURCE_TYPES.TAB);

  await Promise.all([refreshTabsList(), refreshMicStatus(), refreshRecordingsList()]);

  const stateResp = await sendBg(MSG.GET_STATE);
  if (stateResp.ok && stateResp.state) {
    renderState(stateResp.state);
  }
}

init();
