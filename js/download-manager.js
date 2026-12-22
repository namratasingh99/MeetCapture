import { getRecording, getRecordingBlob } from './storage-manager.js';

/**
 * Download a stored recording as a local WebM file via Chrome Downloads API.
 * Must be called from a document context that supports URL.createObjectURL
 * (e.g. popup, recordings page, dashboard, or offscreen document).
 */
export async function downloadRecording(recordingId, { saveAs = true } = {}) {
  const recording = await getRecording(recordingId);
  if (!recording) {
    throw new Error('Recording could not be found in local storage.');
  }

  const blob = await getRecordingBlob(recordingId);
  const objectUrl = URL.createObjectURL(blob);
  const filename = recording.filename || `MeetCapture_${recordingId}.webm`;

  return new Promise((resolve, reject) => {
    let downloadId = null;
    let settled = false;

    const cleanup = () => {
      if (chrome.downloads && chrome.downloads.onChanged) {
        chrome.downloads.onChanged.removeListener(onChanged);
      }
      // Delay revoke slightly to ensure Chrome's download manager finished reading
      setTimeout(() => {
        try {
          URL.revokeObjectURL(objectUrl);
        } catch {
          // Ignore
        }
      }, 5000);
    };

    const onChanged = (delta) => {
      if (delta.id !== downloadId) return;
      if (delta.state && delta.state.current === 'complete') {
        settled = true;
        cleanup();
        resolve({ downloadId, filename });
      } else if (delta.state && delta.state.current === 'interrupted') {
        settled = true;
        cleanup();
        const reason = delta.error?.current || 'INTERRUPTED';
        if (reason === 'USER_CANCELED') {
          reject(new Error('Download was cancelled by the user.'));
        } else if (reason === 'FILE_NO_SPACE') {
          reject(new Error('Download failed: insufficient disk space on target drive.'));
        } else {
          reject(new Error(`Download interrupted (${reason}).`));
        }
      }
    };

    chrome.downloads.onChanged.addListener(onChanged);

    chrome.downloads.download(
      {
        url: objectUrl,
        filename,
        saveAs: Boolean(saveAs),
        conflictAction: 'uniquify',
      },
      (id) => {
        if (chrome.runtime.lastError || !id) {
          if (!settled) {
            settled = true;
            cleanup();
            reject(
              new Error(
                chrome.runtime.lastError?.message || 'Chrome could not start the download.'
              )
            );
          }
          return;
        }
        downloadId = id;
        // Fallback resolve if download completes synchronously before listener attaches
        chrome.downloads.search({ id }, (items) => {
          if (!settled && items && items[0]) {
            if (items[0].state === 'complete') {
              settled = true;
              cleanup();
              resolve({ downloadId, filename });
            } else if (items[0].state === 'interrupted') {
              settled = true;
              cleanup();
              reject(new Error(`Download interrupted (${items[0].error || 'UNKNOWN'}).`));
            }
          }
        });
      }
    );
  });
}
