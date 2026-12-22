/**
 * Microphone Permission & Device Enumeration Helper
 */

export async function getMicPermissionState() {
  if (typeof navigator === 'undefined' || !navigator.permissions) {
    return 'prompt';
  }
  try {
    const status = await navigator.permissions.query({ name: 'microphone' });
    return status.state; // 'granted' | 'prompt' | 'denied'
  } catch {
    return 'prompt';
  }
}

export async function listMicrophones() {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) {
    return [];
  }
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices
      .filter((d) => d.kind === 'audioinput')
      .map((d, idx) => ({
        deviceId: d.deviceId || 'default',
        label: d.label || `Microphone ${idx + 1}`,
      }));
  } catch {
    return [];
  }
}

/**
 * Request microphone access directly from a full tab (Dashboard or Settings).
 * Never call directly from the extension popup if permission is 'prompt',
 * because Chrome closes the popup when focus moves to the permission dialog.
 */
export async function requestMicrophonePermissionDirect() {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('Microphone API (getUserMedia) is unavailable in this browser.');
  }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
  for (const track of stream.getTracks()) {
    track.stop();
  }
  const state = await getMicPermissionState();
  const devices = await listMicrophones();
  return { state, devices };
}
