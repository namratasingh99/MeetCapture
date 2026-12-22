import { MSG } from '../js/constants.js';
import { MeetCaptureRecorder } from '../js/recorder.js';
import { downloadRecording } from '../js/download-manager.js';

const stateEl = document.getElementById('offscreen-state');

function sendStatusEvent(snapshot) {
  if (stateEl) {
    stateEl.textContent = `${snapshot.status} (${snapshot.chunkCount || 0} chunks)`;
  }
  try {
    chrome.runtime.sendMessage(
      {
        type: MSG.OFFSCREEN_STATUS_EVENT,
        payload: snapshot,
      },
      () => {
        // Ignore lastError if service worker is waking up
        void chrome.runtime.lastError;
      }
    );
  } catch {
    // Ignore messaging errors
  }
}

const recorder = new MeetCaptureRecorder({
  onStatusChange: sendStatusEvent,
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.type) return false;

  switch (message.type) {
    case MSG.OFFSCREEN_PING: {
      sendResponse({ ok: true, state: recorder.getStateSnapshot() });
      return false;
    }

    case MSG.OFFSCREEN_GET_STATUS: {
      sendResponse({ ok: true, state: recorder.getStateSnapshot() });
      return false;
    }

    case MSG.OFFSCREEN_START: {
      recorder
        .start(message.payload)
        .then((snapshot) => sendResponse({ ok: true, state: snapshot }))
        .catch((err) =>
          sendResponse({
            ok: false,
            error: err?.message || 'Failed to start recording in offscreen document.',
          })
        );
      return true;
    }

    case MSG.OFFSCREEN_PAUSE: {
      try {
        const snapshot = recorder.pause();
        sendResponse({ ok: true, state: snapshot });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || 'Failed to pause recording.' });
      }
      return false;
    }

    case MSG.OFFSCREEN_RESUME: {
      try {
        const snapshot = recorder.resume();
        sendResponse({ ok: true, state: snapshot });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || 'Failed to resume recording.' });
      }
      return false;
    }

    case MSG.OFFSCREEN_STOP: {
      recorder
        .stop(message.payload?.reason || 'user_stop')
        .then((snapshot) => sendResponse({ ok: true, state: snapshot }))
        .catch((err) =>
          sendResponse({ ok: false, error: err?.message || 'Failed to stop recording.' })
        );
      return true;
    }

    case MSG.OFFSCREEN_AUTO_DOWNLOAD: {
      const { recordingId, saveAs } = message.payload || {};
      downloadRecording(recordingId, { saveAs })
        .then((res) => sendResponse({ ok: true, result: res }))
        .catch((err) =>
          sendResponse({ ok: false, error: err?.message || 'Auto-download failed.' })
        );
      return true;
    }

    default:
      return false;
  }
});
