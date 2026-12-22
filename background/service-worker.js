import {
  DEFAULT_SETTINGS,
  MSG,
  NATIVE_HOST_NAME,
  RECORDING_STATUS,
  SOURCE_LABELS,
  SOURCE_TYPES,
  formatBytes,
  formatDuration,
} from '../js/constants.js';
import {
  getRecording,
  getSettings,
  recoverInterruptedRecordings,
} from '../js/storage-manager.js';
import {
  isActiveGoogleMeetCall,
  isGoogleMeetUrl,
  isTabCapturable,
  listAvailableTabs,
} from '../js/tab-manager.js';

const OFFSCREEN_PATH = 'offscreen/offscreen.html';
const FLOATING_CONTROLS_PATH = 'floating-controls/floating-controls.html';
const SCREEN_SELECTOR_PATH = 'screen-selector/screen-selector.html';
const SESSION_STATE_KEY = 'meetcapture_session_state';
const SAVED_NOTIF_PREFIX = 'mc_rec_saved_';

let offscreenCreating = null;
let floatingWindowId = null;
let screenSelectorWinId = null;
let screenSelectorTabId = null;
let pendingScreenConfig = null;
let activeHostTabId = null;
let activeHostWindowId = null;
let activeSessionId = null;
let pipWindowActive = false;
let pipOpenerTabId = null;
let pipOpenerWindowId = null;
let nativePort = null;
let nativeControlsActive = false;
let nativeExcluded = false;
let nativeDisconnectedExpected = false;
let nativeCloseTimer = null;
const dismissedMeetKeys = new Set();
const activeSavedNotifIds = new Set();
const notifiedSavedIds = new Set();
const hostReadyResolvers = new Map();

let currentState = {
  status: RECORDING_STATUS.READY,
  recordingId: null,
  filename: null,
  sourceType: null,
  isGoogleMeet: false,
  tabTitle: '',
  mimeType: '',
  elapsedMs: 0,
  sizeBytes: 0,
  chunkCount: 0,
  hasMicAudio: false,
  hasSystemAudio: false,
  warnings: [],
  error: null,
  notice: null,
  savedRecording: null,
  detectedMeetTab: null,
  meetBannerDismissed: false,
};

function syncNativeControls(payload) {
  if (!nativePort || !nativeControlsActive) return;
  try {
    nativePort.postMessage({ type: 'state', state: payload });
  } catch {
    // Disconnection handled by onDisconnect listener
  }
}

function closeNativeControls({ sendClose = true, expected = true } = {}) {
  if (nativeCloseTimer) {
    clearTimeout(nativeCloseTimer);
    nativeCloseTimer = null;
  }
  const port = nativePort;
  nativePort = null;
  nativeControlsActive = false;
  nativeExcluded = false;
  if (port) {
    nativeDisconnectedExpected = expected;
    if (sendClose) {
      try {
        port.postMessage({ type: 'close' });
      } catch {
        // Ignore already-closed port
      }
    }
    try {
      port.disconnect();
    } catch {
      // Ignore
    }
  }
}

function launchNativeControls(initialState) {
  closeNativeControls({ sendClose: true, expected: true });
  if (!chrome.runtime?.connectNative) {
    return Promise.resolve({
      active: false,
      excludedFromCapture: false,
      reason: 'chrome.runtime.connectNative unavailable',
    });
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const timeoutId = setTimeout(() => {
      closeNativeControls({ sendClose: true, expected: true });
      finish({
        active: false,
        excludedFromCapture: false,
        reason: 'Native companion timed out before initializing',
      });
    }, 3000);

    let port;
    try {
      port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    } catch (err) {
      clearTimeout(timeoutId);
      finish({
        active: false,
        excludedFromCapture: false,
        reason: err?.message || 'Unable to connect to native companion',
      });
      return;
    }

    nativePort = port;
    nativeDisconnectedExpected = false;

    port.onMessage.addListener((msg) => {
      if (!msg || !msg.type) return;

      if (msg.type === 'ready') {
        clearTimeout(timeoutId);
        if (nativePort !== port) return;

        if (!msg.excludedFromCapture) {
          closeNativeControls({ sendClose: true, expected: true });
          finish({
            active: false,
            excludedFromCapture: false,
            reason: `SetWindowDisplayAffinity failed (code ${msg.affinityError ?? 'unknown'})`,
          });
          return;
        }

        nativeControlsActive = true;
        nativeExcluded = true;
        try {
          port.postMessage({ type: 'init', state: initialState });
        } catch {
          // Ignore
        }
        finish({
          active: true,
          excludedFromCapture: true,
          hwnd: msg.hwnd || null,
        });
        return;
      }

      if (msg.type === 'action') {
        if (msg.action === 'pause') {
          handlePauseRecording().catch(() => {});
        } else if (msg.action === 'resume') {
          handleResumeRecording().catch(() => {});
        } else if (msg.action === 'stop') {
          handleStopRecording().catch(() => {});
        }
        return;
      }

      if (msg.type === 'closed') {
        nativeDisconnectedExpected = true;
        nativeControlsActive = false;
        nativeExcluded = false;
      }
    });

    port.onDisconnect.addListener(() => {
      clearTimeout(timeoutId);
      const errMsg = chrome.runtime.lastError?.message || 'Native companion disconnected';
      const wasActive = nativePort === port && nativeControlsActive;
      const wasExpected = nativeDisconnectedExpected;
      if (nativePort === port) {
        nativePort = null;
        nativeControlsActive = false;
        nativeExcluded = false;
      }

      if (!settled) {
        finish({
          active: false,
          excludedFromCapture: false,
          reason: errMsg,
        });
        return;
      }

      // Unexpected native crash/close mid-recording -> open extension fallback controls immediately
      if (
        wasActive &&
        !wasExpected &&
        (currentState.status === RECORDING_STATUS.RECORDING ||
          currentState.status === RECORDING_STATUS.PAUSED)
      ) {
        currentState.notice = 'Native floating controls disconnected — using fallback extension controls.';
        openFloatingControlWindow().catch(() => {});
        broadcastState();
      }
    });
  });
}

function broadcastState(overridePayload = null) {
  saveSessionState().catch(() => {});
  const payload = overridePayload ? { ...overridePayload } : { ...currentState };
  syncNativeControls(payload);
  try {
    chrome.runtime.sendMessage(
      {
        type: MSG.STATE_UPDATED,
        payload,
      },
      () => {
        void chrome.runtime.lastError;
      }
    );
  } catch {
    // No listeners open
  }
  notifyMeetTabs({
    type: MSG.STATE_UPDATED,
    payload,
  }).catch(() => {});
}

async function notifyMeetTabs(message) {
  try {
    const tabs = await chrome.tabs.query({ url: 'https://meet.google.com/*' });
    for (const tab of tabs) {
      if (typeof tab.id === 'number') {
        chrome.tabs.sendMessage(tab.id, message, () => {
          void chrome.runtime.lastError;
        });
      }
    }
  } catch {
    // Ignore tab messaging errors
  }
}

async function openFloatingControlWindow() {
  if (pipWindowActive || nativeControlsActive) {
    return;
  }
  try {
    if (floatingWindowId !== null) {
      try {
        const existingWin = await chrome.windows.get(floatingWindowId);
        const upd = existingWin?.state === 'minimized' ? { state: 'normal', focused: true } : { focused: true };
        await chrome.windows.update(floatingWindowId, upd).catch(() => {});
        broadcastState();
        return;
      } catch {
        floatingWindowId = null;
      }
    }

    let left = 40;
    let top = 40;
    try {
      const lastWin = await chrome.windows.getLastFocused();
      if (lastWin && typeof lastWin.left === 'number' && typeof lastWin.width === 'number') {
        left = Math.max(20, Math.round(lastWin.left + lastWin.width - 376));
        top = Math.max(20, Math.round(lastWin.top + lastWin.height - 210));
      }
    } catch {
      // Use fallback coordinates
    }

    const win = await chrome.windows.create({
      url: chrome.runtime.getURL(FLOATING_CONTROLS_PATH),
      type: 'popup',
      width: 356,
      height: 186,
      left,
      top,
      focused: true,
    });
    if (win && typeof win.id === 'number') {
      floatingWindowId = win.id;
    }
  } catch {
    // Ignore window creation errors in restricted environments
  }
}

async function closeFloatingControlWindow() {
  if (floatingWindowId === null) return;
  const idToClose = floatingWindowId;
  floatingWindowId = null;
  try {
    await chrome.windows.remove(idToClose);
  } catch {
    // Already closed
  }
}

async function saveSessionState() {
  if (chrome.storage && chrome.storage.session) {
    await chrome.storage.session.set({ [SESSION_STATE_KEY]: currentState });
  }
}

async function loadSessionState() {
  if (chrome.storage && chrome.storage.session) {
    const res = await chrome.storage.session.get(SESSION_STATE_KEY);
    if (res[SESSION_STATE_KEY]) {
      currentState = { ...currentState, ...res[SESSION_STATE_KEY] };
    }
  }
}

async function updateActionIndicator() {
  const status = currentState.status;
  try {
    if (status === RECORDING_STATUS.RECORDING) {
      await chrome.action.setIcon({
        path: {
          16: 'assets/icons/icon16_rec.png',
          32: 'assets/icons/icon32_rec.png',
          48: 'assets/icons/icon48_rec.png',
          128: 'assets/icons/icon128_rec.png',
        },
      });
      await chrome.action.setBadgeText({ text: 'REC' });
      await chrome.action.setBadgeBackgroundColor({ color: '#FF4D5A' });
    } else if (status === RECORDING_STATUS.PAUSED) {
      await chrome.action.setIcon({
        path: {
          16: 'assets/icons/icon16_rec.png',
          32: 'assets/icons/icon32_rec.png',
          48: 'assets/icons/icon48_rec.png',
          128: 'assets/icons/icon128_rec.png',
        },
      });
      await chrome.action.setBadgeText({ text: 'PAU' });
      await chrome.action.setBadgeBackgroundColor({ color: '#F59E0B' });
    } else {
      await chrome.action.setIcon({
        path: {
          16: 'assets/icons/icon16.png',
          32: 'assets/icons/icon32.png',
          48: 'assets/icons/icon48.png',
          128: 'assets/icons/icon128.png',
        },
      });
      if (currentState.detectedMeetTab && !currentState.meetBannerDismissed) {
        await chrome.action.setBadgeText({ text: 'MEET' });
        await chrome.action.setBadgeBackgroundColor({ color: '#7768FF' });
      } else {
        await chrome.action.setBadgeText({ text: '' });
      }
    }
  } catch {
    // Ignore badge/icon errors on unsupported states
  }
}

async function hasOffscreenDocument() {
  if (chrome.runtime.getContexts) {
    const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_PATH);
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [offscreenUrl],
    });
    return contexts.length > 0;
  }
  if (chrome.offscreen && chrome.offscreen.hasDocument) {
    return chrome.offscreen.hasDocument();
  }
  return false;
}

async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) {
    return;
  }
  if (offscreenCreating) {
    await offscreenCreating;
    return;
  }

  offscreenCreating = chrome.offscreen.createDocument({
    url: OFFSCREEN_PATH,
    reasons: ['USER_MEDIA', 'DISPLAY_MEDIA'],
    justification:
      'Record Chrome tabs, entire screens, application windows, and microphone audio in the background.',
  });

  try {
    await offscreenCreating;
  } finally {
    offscreenCreating = null;
  }
}

function sendToOffscreen(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve(response);
    });
  });
}

async function getTabStreamId(targetTabId) {
  return new Promise((resolve, reject) => {
    chrome.tabCapture.getMediaStreamId({ targetTabId }, (streamId) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      if (!streamId) {
        reject(new Error('No stream ID returned by chrome.tabCapture.'));
        return;
      }
      resolve(streamId);
    });
  });
}

async function chooseDesktopStreamId(sources, targetTab = null) {
  return new Promise((resolve) => {
    const cb = (streamId, options) => {
      if (chrome.runtime.lastError) {
        resolve({
          cancelled: false,
          failed: true,
          streamId: null,
          canRequestAudioTrack: false,
          error: chrome.runtime.lastError.message,
        });
        return;
      }
      if (!streamId) {
        resolve({
          cancelled: true,
          failed: false,
          streamId: null,
          canRequestAudioTrack: false,
          error: null,
        });
        return;
      }
      resolve({
        cancelled: false,
        failed: false,
        streamId,
        canRequestAudioTrack: Boolean(options?.canRequestAudioTrack),
      });
    };

    if (targetTab) {
      chrome.desktopCapture.chooseDesktopMedia(sources, targetTab, cb);
    } else {
      chrome.desktopCapture.chooseDesktopMedia(sources, cb);
    }
  });
}

function sendToHostTab(tabId, message) {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, message, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve(response);
    });
  });
}

async function openScreenSelectorWindow(config) {
  pendingScreenConfig = config;

  if (screenSelectorWinId !== null) {
    try {
      await chrome.windows.get(screenSelectorWinId);
      await chrome.windows.update(screenSelectorWinId, { focused: true }).catch(() => {});
      return { winId: screenSelectorWinId, tabId: screenSelectorTabId };
    } catch {
      screenSelectorWinId = null;
      screenSelectorTabId = null;
    }
  }

  const width = 580;
  const height = 500;
  let left = 180;
  let top = 120;
  try {
    const lastWin = await chrome.windows.getLastFocused();
    if (lastWin && typeof lastWin.left === 'number' && typeof lastWin.width === 'number') {
      left = Math.max(20, Math.round(lastWin.left + (lastWin.width - width) / 2));
      top = Math.max(20, Math.round(lastWin.top + (lastWin.height - height) / 2));
    }
  } catch {
    // Use fallback center coordinates
  }

  const win = await chrome.windows.create({
    url: chrome.runtime.getURL(SCREEN_SELECTOR_PATH),
    type: 'popup',
    width,
    height,
    left,
    top,
    focused: true,
  });

  const tab = win?.tabs?.[0];
  if (!win || !tab) {
    throw new Error('Could not open the Entire Screen selection window.');
  }

  try {
    await chrome.windows.update(win.id, { width, height, left, top, focused: true });
  } catch {
    // Ignore resize fallback errors
  }

  screenSelectorWinId = win.id;
  screenSelectorTabId = tab.id;

  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      hostReadyResolvers.delete(tab.id);
      resolve();
    }, 2500);
    hostReadyResolvers.set(tab.id, () => {
      clearTimeout(timer);
      resolve();
    });
  });

  return { winId: win.id, tabId: tab.id };
}

async function createCaptureHostWindow() {
  let left = 40;
  let top = 40;
  try {
    const lastWin = await chrome.windows.getLastFocused();
    if (lastWin && typeof lastWin.left === 'number' && typeof lastWin.width === 'number') {
      left = Math.max(20, Math.round(lastWin.left + lastWin.width - 376));
      top = Math.max(20, Math.round(lastWin.top + lastWin.height - 210));
    }
  } catch {
    // Fallback coordinates
  }

  const win = await chrome.windows.create({
    url: chrome.runtime.getURL(`${FLOATING_CONTROLS_PATH}?mode=host`),
    type: 'popup',
    width: 356,
    height: 186,
    left,
    top,
    focused: true,
  });

  const hostTab = win?.tabs?.[0];
  if (!win || !hostTab) {
    throw new Error('Could not create capture host window.');
  }

  // Wait until floating-controls.js signals HOST_READY (up to 2.5s)
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      hostReadyResolvers.delete(hostTab.id);
      resolve();
    }, 2500);
    hostReadyResolvers.set(hostTab.id, () => {
      clearTimeout(timer);
      resolve();
    });
  });

  const freshHostTab = await chrome.tabs.get(hostTab.id);
  return { win, hostTab: freshHostTab };
}

async function showSavedNotification(recordingId) {
  if (!recordingId || notifiedSavedIds.has(recordingId)) return;
  try {
    const settings = await getSettings();
    if (!settings.notificationsEnabled) return;
    notifiedSavedIds.add(recordingId);
    const notifId = `${SAVED_NOTIF_PREFIX}${recordingId}`;
    activeSavedNotifIds.add(notifId);
    chrome.notifications.create(notifId, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('assets/icons/icon128.png'),
      title: 'Recording saved locally',
      message: 'Your recording is ready in MeetCapture Library.',
      priority: 0,
      silent: true,
    });
    // Shortest supported brief display (~1.8s)
    setTimeout(() => {
      clearNotification(notifId);
      activeSavedNotifIds.delete(notifId);
    }, 1800);
  } catch {
    // Ignore notification errors
  }
}

function clearNotification(id) {
  try {
    chrome.notifications.clear(id, () => {
      void chrome.runtime.lastError;
    });
  } catch {
    // Ignore
  }
}

async function scanForGoogleMeetTabs() {
  try {
    const settings = await getSettings();
    if (!settings.detectGoogleMeet) {
      currentState.detectedMeetTab = null;
      await updateActionIndicator();
      return;
    }

    const tabs = await listAvailableTabs();
    const meetTab =
      tabs.find((t) => t.isActiveMeetCall) || tabs.find((t) => t.isGoogleMeet) || null;

    if (!meetTab) {
      currentState.detectedMeetTab = null;
      currentState.meetBannerDismissed = false;
      await updateActionIndicator();
      return;
    }

    const key = `${meetTab.id}:${meetTab.url}`;
    currentState.detectedMeetTab = {
      id: meetTab.id,
      title: meetTab.title,
      url: meetTab.url,
      isActiveCall: meetTab.isActiveMeetCall,
    };
    currentState.meetBannerDismissed = dismissedMeetKeys.has(key);

    await updateActionIndicator();
    broadcastState();
  } catch {
    // Ignore tab scan errors
  }
}

async function reconcileOffscreenState() {
  await loadSessionState();
  const isActive =
    currentState.status === RECORDING_STATUS.RECORDING ||
    currentState.status === RECORDING_STATUS.PAUSED ||
    currentState.status === RECORDING_STATUS.PROCESSING;

  if (activeHostTabId !== null) {
    try {
      const resp = await sendToHostTab(activeHostTabId, { type: MSG.HOST_GET_STATUS });
      if (resp && resp.ok && resp.state) {
        const hostStatus = resp.state.status;
        const hostActive =
          hostStatus === RECORDING_STATUS.RECORDING ||
          hostStatus === RECORDING_STATUS.PAUSED ||
          hostStatus === RECORDING_STATUS.PROCESSING;
        if (hostActive || isActive) {
          currentState = { ...currentState, ...resp.state };
          await updateActionIndicator();
        }
        return;
      }
    } catch {
      activeHostTabId = null;
      activeHostWindowId = null;
    }
  }

  const offscreenExists = await hasOffscreenDocument();
  if (offscreenExists) {
    try {
      const resp = await sendToOffscreen({ type: MSG.OFFSCREEN_GET_STATUS });
      if (resp && resp.ok && resp.state) {
        const offStatus = resp.state.status;
        const offActive =
          offStatus === RECORDING_STATUS.RECORDING ||
          offStatus === RECORDING_STATUS.PAUSED ||
          offStatus === RECORDING_STATUS.PROCESSING;
        if (offActive || isActive) {
          currentState = {
            ...currentState,
            ...resp.state,
          };
          await updateActionIndicator();
        }
        return;
      }
    } catch {
      // Fall through if offscreen didn't respond
    }
  }

  if (isActive && !offscreenExists && activeHostTabId === null) {
    const recovered = await recoverInterruptedRecordings();
    activeSessionId = null;
    currentState.status = RECORDING_STATUS.ERROR;
    currentState.elapsedMs = 0;
    currentState.sizeBytes = 0;
    currentState.chunkCount = 0;
    currentState.error =
      recovered.length > 0
        ? 'The background recording document closed unexpectedly. Partial recording data was recovered in Recordings.'
        : 'The background recording document closed unexpectedly.';
    await updateActionIndicator();
    broadcastState();
  }
}

async function resetToReadyAfterCancel(noticeMessage) {
  closeNativeControls({ sendClose: true, expected: true });
  activeSessionId = null;
  activeHostTabId = null;
  activeHostWindowId = null;
  currentState = {
    ...currentState,
    status: RECORDING_STATUS.READY,
    recordingId: null,
    filename: null,
    sourceType: null,
    displaySurface: '',
    isGoogleMeet: false,
    tabTitle: '',
    mimeType: '',
    elapsedMs: 0,
    sizeBytes: 0,
    chunkCount: 0,
    hasMicAudio: false,
    hasSystemAudio: false,
    warnings: [],
    error: null,
    notice: noticeMessage,
    savedRecording: null,
  };
  await updateActionIndicator();
  broadcastState();
}

async function handleStartRecording(payload) {
  if (
    currentState.status === RECORDING_STATUS.RECORDING ||
    currentState.status === RECORDING_STATUS.PAUSED ||
    currentState.status === RECORDING_STATUS.WAITING_PERMISSION
  ) {
    return { ok: false, error: 'Recording or permission prompt is already in progress.' };
  }

  const settings = await getSettings();
  const sourceType = payload?.sourceType || settings.defaultSource || SOURCE_TYPES.TAB;
  const overrides = payload?.settingsOverride || {};
  const effectiveSettings = { ...settings, ...overrides };
  const fromDashboard = Boolean(payload?.fromDashboard && payload?.hostTabId);

  activeSessionId = null;
  activeHostTabId = null;
  activeHostWindowId = null;
  currentState.status = RECORDING_STATUS.WAITING_PERMISSION;
  currentState.displaySurface = '';
  currentState.elapsedMs = 0;
  currentState.sizeBytes = 0;
  currentState.chunkCount = 0;
  currentState.error = null;
  currentState.notice = null;
  currentState.savedRecording = null;
  currentState.warnings = [];
  currentState.sourceType = sourceType;
  broadcastState();

  let createdHostWinId = null;

  try {
    let tabTitle = '';
    let tabUrl = '';
    let isGoogleMeet = Boolean(currentState.detectedMeetTab);
    let targetTab = null;

    if (sourceType === SOURCE_TYPES.TAB) {
      if (payload?.targetTabId) {
        try {
          targetTab = await chrome.tabs.get(payload.targetTabId);
        } catch {
          targetTab = null;
        }
      }
      if (!targetTab) {
        const available = await listAvailableTabs();
        const pref =
          available.find((t) => t.active && t.capturable) ||
          available.find((t) => t.isActiveMeetCall && t.capturable) ||
          available.find((t) => t.capturable);
        if (pref) {
          targetTab = await chrome.tabs.get(pref.id).catch(() => null);
        }
      }
      if (!targetTab) {
        throw new Error('No capturable Chrome tab is open. Please open a webpage and try again.');
      }
      if (!isTabCapturable(targetTab.url)) {
        throw new Error(
          'Protected Chrome pages (chrome://, extensions, Chrome Web Store) cannot be captured. Switch to a website or Google Meet tab.'
        );
      }

      tabTitle = targetTab.title || '';
      tabUrl = targetTab.url || '';
      isGoogleMeet = isGoogleMeetUrl(tabUrl);

      // RESTORED PRIMARY CHROME TAB PATH:
      // Try chrome.tabCapture first so no desktop-sharing picker or screen-sharing bar appears.
      let tabStreamId = payload?.tabStreamId || null;
      if (!tabStreamId) {
        try {
          tabStreamId = await getTabStreamId(targetTab.id);
        } catch {
          tabStreamId = null;
        }
      }

      if (tabStreamId) {
        await ensureOffscreenDocument();
        const startResp = await sendToOffscreen({
          type: MSG.OFFSCREEN_START,
          payload: {
            streamId: tabStreamId,
            streamOrigin: 'tab',
            canRequestAudioTrack: true,
            sourceType: SOURCE_TYPES.TAB,
            isGoogleMeet,
            tabTitle,
            tabUrl,
            settings: effectiveSettings,
          },
        });

        if (!startResp || !startResp.ok || startResp.state?.status !== RECORDING_STATUS.RECORDING) {
          throw new Error(startResp?.error || 'Failed to start Chrome Tab recording.');
        }

        activeSessionId = startResp.state.recordingId;
        currentState = {
          ...currentState,
          ...startResp.state,
          error: null,
          notice: null,
        };
        await updateActionIndicator();
        broadcastState();

        if (!fromDashboard) {
          await openFloatingControlWindow();
        } else {
          setTimeout(() => {
            if (
              !pipWindowActive &&
              (currentState.status === RECORDING_STATUS.RECORDING ||
                currentState.status === RECORDING_STATUS.PAUSED)
            ) {
              openFloatingControlWindow().catch(() => {});
            }
          }, 500);
        }

        return { ok: true, state: { ...currentState } };
      }
    }

    // ENTIRE SCREEN SELECTION FLOW:
    // Open the larger centered MeetCapture selection window before Chrome's native screen picker.
    if (sourceType === SOURCE_TYPES.SCREEN) {
      await openScreenSelectorWindow({
        settings: effectiveSettings,
        isGoogleMeet,
      });
      await updateActionIndicator();
      broadcastState();
      return { ok: true, awaitingScreenSelection: true, state: { ...currentState } };
    }

    // INDEPENDENT DESKTOP CAPTURE PIPELINE:
    // Used for Application Window and Chrome Tab fallback when activeTab
    // permission is unavailable on a non-invoked background tab.
    let hostTab = null;
    if (fromDashboard) {
      hostTab = await chrome.tabs.get(payload.hostTabId);
    } else {
      const created = await createCaptureHostWindow();
      hostTab = created.hostTab;
      createdHostWinId = created.win.id;
    }

    const sources =
      sourceType === SOURCE_TYPES.SCREEN
        ? effectiveSettings.systemAudioEnabled
          ? ['screen', 'audio']
          : ['screen']
        : sourceType === SOURCE_TYPES.WINDOW
          ? effectiveSettings.systemAudioEnabled
            ? ['window', 'audio']
            : ['window']
          : effectiveSettings.tabAudioEnabled
            ? ['tab', 'audio']
            : ['tab'];

    const pick = await chooseDesktopStreamId(sources, hostTab);
    if (pick.failed) {
      throw new Error(pick.error || 'Chrome could not open the sharing picker.');
    }
    if (pick.cancelled) {
      if (createdHostWinId !== null) {
        try {
          await chrome.windows.remove(createdHostWinId);
        } catch {
          // Already closed
        }
      }
      const msg =
        'Sharing Not Started – Select a source in Chrome\'s sharing window and click Share to start recording.';
      await resetToReadyAfterCancel(msg);
      return { ok: false, cancelled: true, error: msg };
    }

    const startResp = await sendToHostTab(hostTab.id, {
      type: MSG.HOST_START,
      payload: {
        streamId: pick.streamId,
        streamOrigin: 'desktop',
        canRequestAudioTrack: pick.canRequestAudioTrack,
        sourceType,
        isGoogleMeet,
        tabTitle,
        tabUrl,
        settings: effectiveSettings,
      },
    });

    if (!startResp || !startResp.ok || startResp.state?.status !== RECORDING_STATUS.RECORDING) {
      throw new Error(startResp?.error || 'MediaRecorder failed to start.');
    }

    activeHostTabId = hostTab.id;
    activeHostWindowId = hostTab.windowId;
    activeSessionId = startResp.state.recordingId;
    if (createdHostWinId !== null) {
      floatingWindowId = createdHostWinId;
    }

    currentState = {
      ...currentState,
      ...startResp.state,
      error: null,
      notice: null,
    };
    await updateActionIndicator();
    broadcastState();

    // If started from Dashboard, dashboard.js opens Document PiP immediately after response.
    // If PiP couldn't open (e.g. >5s gesture timeout), open fallback floating controls window.
    if (fromDashboard) {
      setTimeout(() => {
        if (
          !pipWindowActive &&
          (currentState.status === RECORDING_STATUS.RECORDING ||
            currentState.status === RECORDING_STATUS.PAUSED)
        ) {
          openFloatingControlWindow().catch(() => {});
        }
      }, 500);
    }

    return { ok: true, state: { ...currentState } };
  } catch (err) {
    if (createdHostWinId !== null) {
      try {
        await chrome.windows.remove(createdHostWinId);
      } catch {
        // Ignore
      }
    }
    activeHostTabId = null;
    activeHostWindowId = null;
    activeSessionId = null;
    currentState.status = RECORDING_STATUS.ERROR;
    currentState.elapsedMs = 0;
    currentState.error = err?.message || 'Unable to start recording.';
    await updateActionIndicator();
    broadcastState();
    return { ok: false, error: currentState.error };
  }
}

async function sendToActiveRecorder(offscreenType, hostType, payload = {}) {
  if (activeHostTabId !== null) {
    return sendToHostTab(activeHostTabId, { type: hostType, payload });
  }
  if (await hasOffscreenDocument()) {
    return sendToOffscreen({ type: offscreenType, payload });
  }
  return { ok: false, error: 'No active recorder found.' };
}

async function handlePauseRecording() {
  const resp = await sendToActiveRecorder(MSG.OFFSCREEN_PAUSE, MSG.HOST_PAUSE);
  if (resp?.ok && resp.state) {
    currentState = { ...currentState, ...resp.state };
    await updateActionIndicator();
    broadcastState();
  }
  return resp;
}

async function handleResumeRecording() {
  const resp = await sendToActiveRecorder(MSG.OFFSCREEN_RESUME, MSG.HOST_RESUME);
  if (resp?.ok && resp.state) {
    currentState = { ...currentState, ...resp.state };
    await updateActionIndicator();
    broadcastState();
  }
  return resp;
}

async function handleStopRecording() {
  const resp = await sendToActiveRecorder(MSG.OFFSCREEN_STOP, MSG.HOST_STOP, {
    reason: 'user_stop',
  });
  if (!resp?.ok && activeHostTabId === null && !(await hasOffscreenDocument())) {
    currentState.status = RECORDING_STATUS.READY;
    currentState.elapsedMs = 0;
    await closeFloatingControlWindow();
    await updateActionIndicator();
    broadcastState();
  }
  return resp;
}

async function handleOffscreenStatusEvent(snapshot) {
  if (!snapshot) return;
  if (
    activeSessionId &&
    snapshot.recordingId &&
    snapshot.recordingId !== activeSessionId &&
    (currentState.status === RECORDING_STATUS.RECORDING ||
      currentState.status === RECORDING_STATUS.PAUSED)
  ) {
    // Ignore stale status update from an older recording session
    return;
  }

  const prevStatus = currentState.status;

  if (snapshot.status === RECORDING_STATUS.SAVED && prevStatus !== RECORDING_STATUS.SAVED) {
    const rec = snapshot.savedRecording;
    activeSessionId = null;
    activeHostTabId = null;
    activeHostWindowId = null;

    const savedPayload = {
      ...currentState,
      ...snapshot,
      status: RECORDING_STATUS.SAVED,
      elapsedMs: 0,
      sizeBytes: 0,
      chunkCount: 0,
      savedRecording: rec,
    };

    // Broadcast brief SAVED event with elapsedMs=0 so floating controls / native window show SAVED and auto-close
    broadcastState(savedPayload);
    if (nativeControlsActive) {
      nativeCloseTimer = setTimeout(() => {
        closeNativeControls({ sendClose: true, expected: true });
      }, 1750);
    }

    // Reset active background state immediately to Ready + 00:00:00
    currentState = {
      ...currentState,
      status: RECORDING_STATUS.READY,
      recordingId: null,
      filename: null,
      sourceType: null,
      displaySurface: '',
      isGoogleMeet: false,
      tabTitle: '',
      mimeType: '',
      elapsedMs: 0,
      sizeBytes: 0,
      chunkCount: 0,
      hasMicAudio: false,
      hasSystemAudio: false,
      warnings: [],
      error: null,
      notice: null,
      savedRecording: null,
    };

    if (rec?.id) {
      await showSavedNotification(rec.id);
    }

    try {
      chrome.runtime.sendMessage({ type: MSG.RECORDINGS_CHANGED }, () => {
        void chrome.runtime.lastError;
      });
    } catch {
      // Ignore
    }

    const settings = await getSettings();
    if (settings.autoDownload && rec?.id) {
      ensureOffscreenDocument()
        .then(() =>
          sendToOffscreen({
            type: MSG.OFFSCREEN_AUTO_DOWNLOAD,
            payload: { recordingId: rec.id, saveAs: settings.saveAsPrompt },
          })
        )
        .catch((err) => {
          currentState.notice = `Saved locally, but auto-download failed: ${err.message}`;
          broadcastState();
        });
    }

    await updateActionIndicator();
    await saveSessionState();
    return;
  }

  if (snapshot.status === RECORDING_STATUS.ERROR) {
    activeSessionId = null;
    activeHostTabId = null;
    activeHostWindowId = null;
    currentState = {
      ...currentState,
      ...snapshot,
      elapsedMs: 0,
    };
    await updateActionIndicator();
    broadcastState();
    if (nativeControlsActive) {
      nativeCloseTimer = setTimeout(() => {
        closeNativeControls({ sendClose: true, expected: true });
      }, 2600);
    }
    return;
  }

  currentState = {
    ...currentState,
    ...snapshot,
  };
  await updateActionIndicator();
  broadcastState();
}

async function openExtensionPage(pagePath) {
  const targetUrl = chrome.runtime.getURL(pagePath);
  const baseUrl = targetUrl.split('?')[0];
  const tabs = await chrome.tabs.query({});
  const existing = tabs.find((t) => t.url && t.url.startsWith(baseUrl));
  if (existing) {
    await chrome.tabs.update(existing.id, { active: true, url: targetUrl });
    if (existing.windowId) {
      await chrome.windows.update(existing.windowId, { focused: true });
    }
  } else {
    await chrome.tabs.create({ url: targetUrl });
  }
}

// Lifecycle listeners
chrome.runtime.onInstalled.addListener(async () => {
  await recoverInterruptedRecordings();
  await scanForGoogleMeetTabs(false);
});

chrome.runtime.onStartup.addListener(async () => {
  await recoverInterruptedRecordings();
  await scanForGoogleMeetTabs(false);
});

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (changeInfo.url || changeInfo.status === 'complete') {
    if (tab && isGoogleMeetUrl(tab.url)) {
      scanForGoogleMeetTabs(true);
    } else if (
      currentState.detectedMeetTab &&
      tab &&
      tab.id === currentState.detectedMeetTab.id &&
      !isGoogleMeetUrl(tab.url)
    ) {
      scanForGoogleMeetTabs(false);
    }
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  if (tabId === pipOpenerTabId) {
    pipWindowActive = false;
    pipOpenerTabId = null;
    pipOpenerWindowId = null;
  }
  if (tabId === screenSelectorTabId) {
    screenSelectorTabId = null;
    screenSelectorWinId = null;
    pendingScreenConfig = null;
    if (currentState.status === RECORDING_STATUS.WAITING_PERMISSION) {
      await resetToReadyAfterCancel('Entire Screen selection cancelled.');
    }
  }
  if (tabId === activeHostTabId) {
    activeHostTabId = null;
    activeHostWindowId = null;
    if (
      currentState.status === RECORDING_STATUS.RECORDING ||
      currentState.status === RECORDING_STATUS.PAUSED ||
      currentState.status === RECORDING_STATUS.PROCESSING
    ) {
      const recovered = await recoverInterruptedRecordings();
      activeSessionId = null;
      currentState.status = RECORDING_STATUS.ERROR;
      currentState.elapsedMs = 0;
      currentState.sizeBytes = 0;
      currentState.chunkCount = 0;
      currentState.error =
        recovered.length > 0
          ? 'The recording host window closed unexpectedly. Partial data was recovered in Recordings.'
          : 'The recording host window closed unexpectedly.';
      await updateActionIndicator();
      broadcastState();
    }
  }
  if (currentState.detectedMeetTab && currentState.detectedMeetTab.id === tabId) {
    scanForGoogleMeetTabs();
  }
});

chrome.windows.onRemoved.addListener((windowId) => {
  if (windowId === floatingWindowId) {
    floatingWindowId = null;
  }
  if (windowId === screenSelectorWinId) {
    screenSelectorWinId = null;
    screenSelectorTabId = null;
    pendingScreenConfig = null;
    if (currentState.status === RECORDING_STATUS.WAITING_PERMISSION) {
      resetToReadyAfterCancel('Entire Screen selection cancelled.').catch(() => {});
    }
  }
  if (windowId === pipOpenerWindowId) {
    pipWindowActive = false;
    pipOpenerTabId = null;
    pipOpenerWindowId = null;
  }
});

chrome.notifications.onClicked.addListener(async (notifId) => {
  if (notifId.startsWith(SAVED_NOTIF_PREFIX)) {
    const recId = notifId.slice(SAVED_NOTIF_PREFIX.length);
    const existing = recId ? await getRecording(recId).catch(() => null) : null;
    clearNotification(notifId);
    activeSavedNotifIds.delete(notifId);
    if (!existing) {
      return;
    }
    openExtensionPage(`recordings/recordings.html?id=${encodeURIComponent(recId)}`).catch(() => {});
  }
});

// Central message router
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return false;

  switch (message.type) {
    case MSG.GET_STATE: {
      reconcileOffscreenState()
        .then(() => scanForGoogleMeetTabs(false))
        .then(() => sendResponse({ ok: true, state: { ...currentState } }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    case MSG.GET_TABS: {
      listAvailableTabs()
        .then((tabs) => sendResponse({ ok: true, tabs }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    case MSG.START_RECORDING: {
      handleStartRecording(message.payload)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    case MSG.PAUSE_RECORDING: {
      handlePauseRecording()
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    case MSG.RESUME_RECORDING: {
      handleResumeRecording()
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    case MSG.STOP_RECORDING: {
      handleStopRecording()
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    case MSG.CLEAR_ERROR: {
      currentState.error = null;
      currentState.notice = null;
      if (
        currentState.status === RECORDING_STATUS.ERROR ||
        currentState.status === RECORDING_STATUS.SAVED
      ) {
        currentState.status = RECORDING_STATUS.READY;
        currentState.elapsedMs = 0;
        currentState.sizeBytes = 0;
        currentState.chunkCount = 0;
        currentState.warnings = [];
      }
      updateActionIndicator().catch(() => {});
      broadcastState();
      sendResponse({ ok: true, state: { ...currentState } });
      return false;
    }

    case MSG.DISMISS_MEET_BANNER: {
      if (currentState.detectedMeetTab) {
        const key = `${currentState.detectedMeetTab.id}:${currentState.detectedMeetTab.url}`;
        dismissedMeetKeys.add(key);
        currentState.meetBannerDismissed = true;
        updateActionIndicator().catch(() => {});
        broadcastState();
      }
      sendResponse({ ok: true });
      return false;
    }

    case MSG.SETTINGS_UPDATED: {
      scanForGoogleMeetTabs(false).then(() => sendResponse({ ok: true }));
      return true;
    }

    case MSG.OPEN_PAGE: {
      openExtensionPage(message.payload?.path || 'dashboard/dashboard.html')
        .then(() => sendResponse({ ok: true }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    case MSG.PIP_STATUS_CHANGED: {
      pipWindowActive = Boolean(message.payload?.active);
      if (pipWindowActive) {
        pipOpenerTabId = sender?.tab?.id ?? null;
        pipOpenerWindowId = sender?.tab?.windowId ?? null;
      } else {
        pipOpenerTabId = null;
        pipOpenerWindowId = null;
      }
      sendResponse({ ok: true });
      return false;
    }

    case MSG.SET_CAMERA_BUBBLE: {
      notifyMeetTabs({
        type: MSG.CAMERA_BUBBLE_SYNC,
        payload: { enabled: Boolean(message.payload?.enabled) },
      })
        .then(() => sendResponse({ ok: true }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    }

    case MSG.RECORDING_DELETED: {
      const deletedId = message.payload?.recordingId;
      if (deletedId) {
        const notifId = `${SAVED_NOTIF_PREFIX}${deletedId}`;
        clearNotification(notifId);
        activeSavedNotifIds.delete(notifId);
        if (currentState.savedRecording?.id === deletedId) {
          currentState.savedRecording = null;
          if (currentState.status === RECORDING_STATUS.SAVED) {
            currentState.status = RECORDING_STATUS.READY;
          }
          broadcastState();
        }
      }
      sendResponse({ ok: true });
      return false;
    }

    case MSG.HOST_READY: {
      const tabId = sender?.tab?.id;
      if (typeof tabId === 'number' && hostReadyResolvers.has(tabId)) {
        const resolve = hostReadyResolvers.get(tabId);
        hostReadyResolvers.delete(tabId);
        resolve();
      }
      sendResponse({ ok: true });
      return false;
    }

    case MSG.SCREEN_SELECTOR_GET_CONFIG: {
      sendResponse({ ok: true, config: pendingScreenConfig });
      return false;
    }

    case MSG.SCREEN_SELECTOR_STARTED: {
      const data = message.payload || {};
      screenSelectorWinId = null;
      screenSelectorTabId = null;
      pendingScreenConfig = null;
      activeHostTabId = data.tabId ?? sender?.tab?.id ?? null;
      activeHostWindowId = data.windowId ?? sender?.tab?.windowId ?? null;
      floatingWindowId = activeHostWindowId;
      activeSessionId = data.state?.recordingId || null;
      if (data.state) {
        currentState = {
          ...currentState,
          ...data.state,
          error: null,
          notice: data.state.warnings?.length ? data.state.warnings[data.state.warnings.length - 1] : null,
        };
      }
      launchNativeControls(currentState)
        .then(async (nativeRes) => {
          currentState.nativeExcluded = Boolean(nativeRes?.excludedFromCapture);
          if (nativeRes?.active) {
            floatingWindowId = null;
          } else if (nativeRes?.reason) {
            currentState.notice = `Capture exclusion unavailable (${nativeRes.reason}). Using Document PiP controls.`;
          }
          await updateActionIndicator().catch(() => {});
          broadcastState();
          sendResponse({
            ok: true,
            nativeControls: nativeRes,
            state: { ...currentState },
          });
        })
        .catch(() => {
          sendResponse({
            ok: true,
            nativeControls: { active: false, excludedFromCapture: false, reason: 'Companion launch error' },
            state: { ...currentState },
          });
        });
      return true;
    }

    case MSG.SCREEN_SELECTOR_CANCEL: {
      closeNativeControls({ sendClose: true, expected: true });
      screenSelectorWinId = null;
      screenSelectorTabId = null;
      pendingScreenConfig = null;
      const msgText =
        message.payload?.message ||
        (message.payload?.reason === 'picker_cancelled'
          ? 'Sharing Not Started – Select a source in Chrome\'s sharing window and click Share to start recording.'
          : 'Entire Screen selection cancelled.');
      resetToReadyAfterCancel(msgText)
        .then(() => sendResponse({ ok: true, state: { ...currentState } }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    }

    case MSG.OFFSCREEN_STATUS_EVENT: {
      handleOffscreenStatusEvent(message.payload)
        .then(() => sendResponse({ ok: true }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    }

    default:
      return false;
  }
});
