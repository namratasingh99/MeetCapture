import {
  MSG,
  applyTheme,
  buildFilename,
  getSupportedMimeTypes,
} from '../js/constants.js';
import {
  getSettings,
  resetSettings,
  saveSettings,
} from '../js/storage-manager.js';
import {
  getMicPermissionState,
  listMicrophones,
  requestMicrophonePermissionDirect,
} from '../js/mic-helper.js';

let settings = {};
let micTestStream = null;
let micTestCtx = null;
let micTestRaf = null;
let toastTimer = null;

const saveToast = document.getElementById('save-toast');
const micPermBadge = document.getElementById('mic-perm-badge');
const micPermLabel = document.getElementById('mic-perm-label');
const micPermBox = document.getElementById('mic-permission-box');
const micPermHeading = document.getElementById('mic-perm-heading');
const micPermDesc = document.getElementById('mic-perm-desc');
const btnRequestMic = document.getElementById('btn-request-mic');
const btnTestMic = document.getElementById('btn-test-mic');
const micMeterWrap = document.getElementById('mic-meter-wrap');
const micMeterFill = document.getElementById('mic-meter-fill');

const sMicEnabled = document.getElementById('s-mic-enabled');
const sMicDevice = document.getElementById('s-mic-device');
const sSysAudio = document.getElementById('s-sys-audio');
const sTabAudio = document.getElementById('s-tab-audio');
const sDsp = document.getElementById('s-dsp');

const sQuality = document.getElementById('s-quality');
const sFps = document.getElementById('s-fps');
const sFormat = document.getElementById('s-format');
const codecPills = document.getElementById('codec-pills');

const sDefaultSource = document.getElementById('s-default-source');
const sFilenamePattern = document.getElementById('s-filename-pattern');
const filenamePreview = document.getElementById('filename-preview');
const sAutoDownload = document.getElementById('s-auto-download');
const sSaveAs = document.getElementById('s-save-as');
const sDetectMeet = document.getElementById('s-detect-meet');
const sCameraBubble = document.getElementById('s-camera-bubble');
const sNotifications = document.getElementById('s-notifications');
const sTheme = document.getElementById('s-theme');

function showSavedToast() {
  saveToast.classList.add('visible');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => saveToast.classList.remove('visible'), 1800);
}

async function updateSetting(patch) {
  settings = await saveSettings(patch);
  showSavedToast();
  chrome.runtime.sendMessage({ type: MSG.SETTINGS_UPDATED }, () => void chrome.runtime.lastError);
}

function updateFilenamePreview() {
  filenamePreview.textContent = buildFilename({
    pattern: sFilenamePattern.value,
    sourceType: sDefaultSource.value,
    isGoogleMeet: true,
  });
}

function renderCodecSupport() {
  const list = getSupportedMimeTypes();
  codecPills.innerHTML = '';
  list.forEach((c) => {
    const span = document.createElement('span');
    span.className = `codec-pill ${c.supported ? 'supported' : ''}`;
    span.textContent = `${c.label}: ${c.supported ? 'Supported' : 'Unavailable'}`;
    codecPills.appendChild(span);
  });
}

async function refreshMicUI() {
  const perm = await getMicPermissionState();
  const devices = await listMicrophones();

  sMicDevice.innerHTML = '';
  if (devices.length === 0) {
    const opt = document.createElement('option');
    opt.value = 'default';
    opt.textContent = perm === 'granted' ? 'No microphone detected' : 'Grant access to list microphones';
    sMicDevice.appendChild(opt);
  } else {
    devices.forEach((d) => {
      const opt = document.createElement('option');
      opt.value = d.deviceId;
      opt.textContent = d.label;
      sMicDevice.appendChild(opt);
    });
    if (settings.selectedMicId && [...sMicDevice.options].some((o) => o.value === settings.selectedMicId)) {
      sMicDevice.value = settings.selectedMicId;
    }
  }

  if (perm === 'granted') {
    micPermBadge.className = 'status-badge status-saved';
    micPermLabel.textContent = 'Granted';
    micPermHeading.textContent = 'Microphone Access Granted';
    micPermDesc.textContent =
      devices.length > 0
        ? `${devices.length} microphone device(s) available for recording.`
        : 'Permission is granted, but no microphone hardware was found.';
    btnRequestMic.classList.add('hidden');
    btnTestMic.classList.toggle('hidden', devices.length === 0);
  } else if (perm === 'denied') {
    micPermBadge.className = 'status-badge status-error';
    micPermLabel.textContent = 'Denied';
    micPermHeading.textContent = 'Microphone Permission Denied';
    micPermDesc.textContent =
      'Click the site-settings icon in Chrome\'s address bar to allow Microphone for MeetCapture, then click Retry.';
    btnRequestMic.textContent = 'Retry Permission';
    btnRequestMic.classList.remove('hidden');
    btnTestMic.classList.add('hidden');
  } else {
    micPermBadge.className = 'status-badge status-waiting_permission';
    micPermLabel.textContent = 'Not Requested';
    micPermHeading.textContent = 'Microphone Access Required for Voice';
    micPermDesc.textContent =
      'Click "Grant Microphone Access" to approve Chrome\'s microphone prompt for MeetCapture.';
    btnRequestMic.textContent = 'Grant Microphone Access';
    btnRequestMic.classList.remove('hidden');
    btnTestMic.classList.add('hidden');
  }
}

async function stopMicTest() {
  if (micTestRaf) {
    cancelAnimationFrame(micTestRaf);
    micTestRaf = null;
  }
  if (micTestStream) {
    micTestStream.getTracks().forEach((t) => t.stop());
    micTestStream = null;
  }
  if (micTestCtx) {
    try {
      await micTestCtx.close();
    } catch {
      // Ignore
    }
    micTestCtx = null;
  }
  micMeterWrap.classList.add('hidden');
  micMeterFill.style.width = '0%';
  btnTestMic.textContent = 'Test Mic Level';
}

async function toggleMicTest() {
  if (micTestStream) {
    await stopMicTest();
    return;
  }
  try {
    const devId = sMicDevice.value;
    micTestStream = await navigator.mediaDevices.getUserMedia({
      audio: devId && devId !== 'default' ? { deviceId: { ideal: devId } } : true,
      video: false,
    });
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    micTestCtx = new AudioCtx();
    const src = micTestCtx.createMediaStreamSource(micTestStream);
    const analyser = micTestCtx.createAnalyser();
    analyser.fftSize = 256;
    src.connect(analyser);

    const data = new Uint8Array(analyser.frequencyBinCount);
    micMeterWrap.classList.remove('hidden');
    btnTestMic.textContent = 'Stop Mic Test';

    const draw = () => {
      analyser.getByteFrequencyData(data);
      const avg = data.reduce((a, b) => a + b, 0) / data.length;
      const pct = Math.min(100, Math.round((avg / 90) * 100));
      micMeterFill.style.width = `${pct}%`;
      micTestRaf = requestAnimationFrame(draw);
    };
    draw();
  } catch (err) {
    micPermDesc.textContent = `Could not start mic test: ${err.message}`;
    await stopMicTest();
  }
}

function hydrateForm() {
  applyTheme(settings.theme);
  sMicEnabled.checked = Boolean(settings.micEnabled);
  sSysAudio.checked = Boolean(settings.systemAudioEnabled);
  sTabAudio.checked = Boolean(settings.tabAudioEnabled);
  sDsp.checked = Boolean(settings.echoCancellation);

  sQuality.value = settings.videoQuality || '1080p';
  sFps.value = String(settings.frameRate || 30);
  sFormat.value = settings.videoFormat || 'auto';

  sDefaultSource.value = settings.defaultSource || 'tab';
  sFilenamePattern.value = settings.filenamePattern || 'MeetCapture_{source}_{date}_{time}';
  sAutoDownload.checked = Boolean(settings.autoDownload);
  sSaveAs.checked = Boolean(settings.saveAsPrompt);
  sDetectMeet.checked = Boolean(settings.detectGoogleMeet);
  sCameraBubble.checked = Boolean(settings.cameraBubbleEnabled);
  sNotifications.checked = Boolean(settings.notificationsEnabled);
  sTheme.value = settings.theme || 'dark';

  updateFilenamePreview();
  renderCodecSupport();
}

btnRequestMic.addEventListener('click', async () => {
  try {
    await requestMicrophonePermissionDirect();
    await updateSetting({ micEnabled: true });
    sMicEnabled.checked = true;
    await refreshMicUI();
    chrome.runtime.sendMessage({ type: MSG.MIC_PERMISSION_UPDATED }, () => void chrome.runtime.lastError);
  } catch (err) {
    await refreshMicUI();
    micPermDesc.textContent = `Microphone permission failed (${err.name}: ${err.message}). If blocked, allow Microphone in Chrome site settings and click Retry.`;
  }
});

btnTestMic.addEventListener('click', toggleMicTest);

sMicEnabled.addEventListener('change', () => updateSetting({ micEnabled: sMicEnabled.checked }));
sMicDevice.addEventListener('change', () => updateSetting({ selectedMicId: sMicDevice.value }));
sSysAudio.addEventListener('change', () => updateSetting({ systemAudioEnabled: sSysAudio.checked }));
sTabAudio.addEventListener('change', () => updateSetting({ tabAudioEnabled: sTabAudio.checked }));
sDsp.addEventListener('change', () =>
  updateSetting({
    echoCancellation: sDsp.checked,
    noiseSuppression: sDsp.checked,
    autoGainControl: sDsp.checked,
  })
);

sQuality.addEventListener('change', () => updateSetting({ videoQuality: sQuality.value }));
sFps.addEventListener('change', () => updateSetting({ frameRate: Number(sFps.value) }));
sFormat.addEventListener('change', () => updateSetting({ videoFormat: sFormat.value }));

sDefaultSource.addEventListener('change', () => {
  updateSetting({ defaultSource: sDefaultSource.value });
  updateFilenamePreview();
});
sFilenamePattern.addEventListener('input', () => {
  updateFilenamePreview();
  updateSetting({ filenamePattern: sFilenamePattern.value });
});
sAutoDownload.addEventListener('change', () => updateSetting({ autoDownload: sAutoDownload.checked }));
sSaveAs.addEventListener('change', () => updateSetting({ saveAsPrompt: sSaveAs.checked }));
sDetectMeet.addEventListener('change', () => updateSetting({ detectGoogleMeet: sDetectMeet.checked }));
sCameraBubble.addEventListener('change', () => {
  updateSetting({ cameraBubbleEnabled: sCameraBubble.checked });
  chrome.runtime.sendMessage(
    { type: MSG.SET_CAMERA_BUBBLE, payload: { enabled: sCameraBubble.checked } },
    () => void chrome.runtime.lastError
  );
});
sNotifications.addEventListener('change', () => updateSetting({ notificationsEnabled: sNotifications.checked }));
sTheme.addEventListener('change', () => {
  applyTheme(sTheme.value);
  updateSetting({ theme: sTheme.value });
});

document.getElementById('btn-reset-settings').addEventListener('click', async () => {
  settings = await resetSettings();
  hydrateForm();
  await refreshMicUI();
  showSavedToast();
  chrome.runtime.sendMessage({ type: MSG.SETTINGS_UPDATED }, () => void chrome.runtime.lastError);
});

async function init() {
  settings = await getSettings();
  hydrateForm();
  await refreshMicUI();

  const params = new URLSearchParams(window.location.search);
  if (params.get('requestMic') === '1') {
    micPermBox.classList.add('highlight');
    micPermBox.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
}

window.addEventListener('beforeunload', () => {
  stopMicTest();
});

init();
