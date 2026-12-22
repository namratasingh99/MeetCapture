/**
 * MeetCapture Shared Constants, Defaults, and Utilities
 */

export const RECORDING_STATUS = {
  READY: 'ready',
  WAITING_PERMISSION: 'waiting_permission',
  RECORDING: 'recording',
  PAUSED: 'paused',
  PROCESSING: 'processing',
  SAVED: 'saved',
  ERROR: 'error',
};

export const STATUS_LABELS = {
  [RECORDING_STATUS.READY]: 'Ready',
  [RECORDING_STATUS.WAITING_PERMISSION]: 'Waiting for permission',
  [RECORDING_STATUS.RECORDING]: 'Recording',
  [RECORDING_STATUS.PAUSED]: 'Paused',
  [RECORDING_STATUS.PROCESSING]: 'Processing',
  [RECORDING_STATUS.SAVED]: 'Saved',
  [RECORDING_STATUS.ERROR]: 'Error',
};

export const SOURCE_TYPES = {
  TAB: 'tab',
  SCREEN: 'screen',
  WINDOW: 'window',
};

export const SOURCE_LABELS = {
  [SOURCE_TYPES.TAB]: 'Chrome Tab',
  [SOURCE_TYPES.SCREEN]: 'Entire Screen',
  [SOURCE_TYPES.WINDOW]: 'Application Window',
};

export const RESOLUTION_PRESETS = {
  '720p': { label: '720p HD (1280×720)', width: 1280, height: 720, bitrate: 3_500_000 },
  '1080p': { label: '1080p Full HD (1920×1080)', width: 1920, height: 1080, bitrate: 6_000_000 },
  '1440p': { label: '1440p QHD (2560×1440)', width: 2560, height: 1440, bitrate: 10_000_000 },
  '2160p': { label: '4K UHD (3840×2160)', width: 3840, height: 2160, bitrate: 16_000_000 },
  'native': { label: 'Source Native (Auto)', width: null, height: null, bitrate: 8_000_000 },
};

export const DEFAULT_SETTINGS = {
  defaultSource: SOURCE_TYPES.TAB,
  videoQuality: '1080p',
  frameRate: 30,
  videoFormat: 'auto', // 'auto' | 'vp9' | 'vp8' | 'webm'
  micEnabled: false,
  systemAudioEnabled: true,
  tabAudioEnabled: true,
  selectedMicId: 'default',
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  filenamePattern: 'MeetCapture_{source}_{date}_{time}',
  autoDownload: false,
  saveAsPrompt: true,
  detectGoogleMeet: true,
  cameraBubbleEnabled: false,
  notificationsEnabled: true,
  theme: 'dark', // 'dark' | 'midnight' | 'light'
};

export const NATIVE_HOST_NAME = 'com.meetcapture.controls';

export const MSG = {
  // UI <-> Service Worker
  GET_STATE: 'mc:get-state',
  STATE_UPDATED: 'mc:state-updated',
  START_RECORDING: 'mc:start-recording',
  PAUSE_RECORDING: 'mc:pause-recording',
  RESUME_RECORDING: 'mc:resume-recording',
  STOP_RECORDING: 'mc:stop-recording',
  CLEAR_ERROR: 'mc:clear-error',
  GET_TABS: 'mc:get-tabs',
  DISMISS_MEET_BANNER: 'mc:dismiss-meet-banner',
  SETTINGS_UPDATED: 'mc:settings-updated',
  MIC_PERMISSION_UPDATED: 'mc:mic-permission-updated',
  OPEN_PAGE: 'mc:open-page',
  RECORDINGS_CHANGED: 'mc:recordings-changed',
  RECORDING_DELETED: 'mc:recording-deleted',
  CAMERA_BUBBLE_SYNC: 'mc:camera-bubble-sync',
  SET_CAMERA_BUBBLE: 'mc:set-camera-bubble',
  PIP_STATUS_CHANGED: 'mc:pip-status-changed',

  // Service Worker <-> Capture Host (Dashboard / Floating Host / Screen Selector)
  HOST_START: 'mc:host-start',
  HOST_PAUSE: 'mc:host-pause',
  HOST_RESUME: 'mc:host-resume',
  HOST_STOP: 'mc:host-stop',
  HOST_GET_STATUS: 'mc:host-get-status',
  HOST_READY: 'mc:host-ready',
  SCREEN_SELECTOR_GET_CONFIG: 'mc:screen-selector-get-config',
  SCREEN_SELECTOR_STARTED: 'mc:screen-selector-started',
  SCREEN_SELECTOR_CANCEL: 'mc:screen-selector-cancel',

  // Service Worker <-> Offscreen
  OFFSCREEN_PING: 'mc:offscreen-ping',
  OFFSCREEN_START: 'mc:offscreen-start',
  OFFSCREEN_PAUSE: 'mc:offscreen-pause',
  OFFSCREEN_RESUME: 'mc:offscreen-resume',
  OFFSCREEN_STOP: 'mc:offscreen-stop',
  OFFSCREEN_GET_STATUS: 'mc:offscreen-get-status',
  OFFSCREEN_STATUS_EVENT: 'mc:offscreen-status-event',
  OFFSCREEN_AUTO_DOWNLOAD: 'mc:offscreen-auto-download',
};

export const MEET_URL_REGEX = /^https:\/\/meet\.google\.com\/([a-z]{3}-[a-z]{4}-[a-z]{3}|_meet|new|$|\?)/i;
export const MEET_ACTIVE_CODE_REGEX = /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}/i;

/**
 * Format milliseconds as HH:MM:SS.
 */
export function formatDuration(ms) {
  const totalSeconds = Math.max(0, Math.floor((ms || 0) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return [hours, minutes, seconds]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
}

/**
 * Format byte size cleanly (B, KB, MB, GB).
 */
export function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / Math.pow(1024, idx);
  return `${value >= 100 || idx === 0 ? Math.round(value) : value.toFixed(1)} ${units[idx]}`;
}

/**
 * Format date for display.
 */
export function formatDateTime(timestamp) {
  try {
    return new Intl.DateTimeFormat(undefined, {
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(timestamp));
  } catch {
    return new Date(timestamp).toLocaleString();
  }
}

/**
 * Sanitize filename characters invalid on Windows/macOS/Linux.
 */
export function sanitizeFilename(name) {
  return String(name || 'MeetCapture_Recording')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 140);
}

/**
 * Generate a meaningful WebM filename from pattern + recording context.
 * Example: MeetCapture_GoogleMeet_2026-12-18_15-30.webm
 */
export function buildFilename({
  pattern = DEFAULT_SETTINGS.filenamePattern,
  sourceType = SOURCE_TYPES.TAB,
  isGoogleMeet = false,
  timestamp = Date.now(),
} = {}) {
  const d = new Date(timestamp);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  const sec = String(d.getSeconds()).padStart(2, '0');

  const sourceLabel = isGoogleMeet
    ? 'GoogleMeet'
    : sourceType === SOURCE_TYPES.SCREEN
      ? 'EntireScreen'
      : sourceType === SOURCE_TYPES.WINDOW
        ? 'AppWindow'
        : 'ChromeTab';

  const base = (pattern || DEFAULT_SETTINGS.filenamePattern)
    .replace(/\{source\}/gi, sourceLabel)
    .replace(/\{date\}/gi, `${yyyy}-${mm}-${dd}`)
    .replace(/\{time\}/gi, `${hh}-${min}-${sec}`)
    .replace(/\.webm$/i, '');

  return `${sanitizeFilename(base)}.webm`;
}

/**
 * Probe MediaRecorder MIME type support in the current browser context.
 */
export function getSupportedMimeTypes() {
  if (typeof MediaRecorder === 'undefined') {
    return [];
  }
  const candidates = [
    { key: 'vp9', mimeType: 'video/webm;codecs=vp9,opus', label: 'WebM (VP9 + Opus)' },
    { key: 'vp8', mimeType: 'video/webm;codecs=vp8,opus', label: 'WebM (VP8 + Opus)' },
    { key: 'vp9_video', mimeType: 'video/webm;codecs=vp9', label: 'WebM (VP9)' },
    { key: 'vp8_video', mimeType: 'video/webm;codecs=vp8', label: 'WebM (VP8)' },
    { key: 'webm', mimeType: 'video/webm', label: 'WebM (Default)' },
  ];
  return candidates.map((c) => ({
    ...c,
    supported: MediaRecorder.isTypeSupported(c.mimeType),
  }));
}

/**
 * Select the best supported MIME type given the user's preference.
 */
export function resolveMimeType(preferred = 'auto') {
  if (typeof MediaRecorder === 'undefined') {
    return null;
  }
  const orderByPref = {
    auto: [
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm',
    ],
    vp9: [
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp9',
      'video/webm;codecs=vp8,opus',
      'video/webm',
    ],
    vp8: [
      'video/webm;codecs=vp8,opus',
      'video/webm;codecs=vp8',
      'video/webm',
    ],
    webm: [
      'video/webm',
      'video/webm;codecs=vp8,opus',
      'video/webm;codecs=vp9,opus',
    ],
  };
  const candidates = orderByPref[preferred] || orderByPref.auto;
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return '';
}

/**
 * Apply theme class to document root.
 */
export function applyTheme(theme = 'dark') {
  const root = document.documentElement;
  root.setAttribute('data-theme', theme || 'dark');
}
