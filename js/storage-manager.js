import { DEFAULT_SETTINGS } from './constants.js';

const DB_NAME = 'MeetCaptureDB';
const DB_VERSION = 1;
const STORE_RECORDINGS = 'recordings';
const STORE_CHUNKS = 'chunks';
const SETTINGS_KEY = 'meetcapture_settings';

let dbPromise = null;

/**
 * Open (and upgrade if needed) the IndexedDB database.
 */
export function openDB() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable in this browser context.'));
      return;
    }

    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = event.target.result;

      if (!db.objectStoreNames.contains(STORE_RECORDINGS)) {
        const recStore = db.createObjectStore(STORE_RECORDINGS, { keyPath: 'id' });
        recStore.createIndex('createdAt', 'createdAt', { unique: false });
        recStore.createIndex('status', 'status', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORE_CHUNKS)) {
        const chunkStore = db.createObjectStore(STORE_CHUNKS, {
          keyPath: ['recordingId', 'chunkIndex'],
        });
        chunkStore.createIndex('recordingId', 'recordingId', { unique: false });
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };

    request.onerror = () => {
      dbPromise = null;
      reject(request.error || new Error('Failed to open IndexedDB.'));
    };

    request.onblocked = () => {
      reject(new Error('IndexedDB open request was blocked by another connection.'));
    };
  });

  return dbPromise;
}

function wrapRequest(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB request failed.'));
  });
}

function wrapTransaction(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed.'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted.'));
  });
}

/**
 * Normalize storage errors (especially QuotaExceededError).
 */
export function formatStorageError(err) {
  if (!err) return 'Unknown storage error.';
  const name = err.name || '';
  const msg = err.message || String(err);
  if (name === 'QuotaExceededError' || /quota/i.test(msg)) {
    return 'Insufficient local disk space or browser storage quota exceeded. Free up space or delete old recordings.';
  }
  return msg;
}

/**
 * Create a new recording metadata entry in IndexedDB.
 */
export async function createRecordingSession(metadata) {
  const db = await openDB();
  const tx = db.transaction(STORE_RECORDINGS, 'readwrite');
  const store = tx.objectStore(STORE_RECORDINGS);
  const record = {
    id: metadata.id,
    filename: metadata.filename,
    title: metadata.title || metadata.filename,
    sourceType: metadata.sourceType,
    sourceLabel: metadata.sourceLabel || metadata.sourceType,
    isGoogleMeet: Boolean(metadata.isGoogleMeet),
    tabTitle: metadata.tabTitle || '',
    tabUrl: metadata.tabUrl || '',
    mimeType: metadata.mimeType || 'video/webm',
    hasMicAudio: Boolean(metadata.hasMicAudio),
    hasSystemAudio: Boolean(metadata.hasSystemAudio),
    quality: metadata.quality || '1080p',
    frameRate: metadata.frameRate || 30,
    status: 'recording',
    durationMs: 0,
    sizeBytes: 0,
    chunkCount: 0,
    createdAt: metadata.createdAt || Date.now(),
    updatedAt: Date.now(),
    completedAt: null,
  };
  store.put(record);
  await wrapTransaction(tx);
  return record;
}

/**
 * Append a media chunk to IndexedDB without retaining it in memory.
 */
export async function saveChunk(recordingId, chunkIndex, blob) {
  const db = await openDB();
  const tx = db.transaction([STORE_CHUNKS, STORE_RECORDINGS], 'readwrite');
  const chunkStore = tx.objectStore(STORE_CHUNKS);
  const recStore = tx.objectStore(STORE_RECORDINGS);

  chunkStore.put({
    recordingId,
    chunkIndex,
    data: blob,
    size: blob.size,
    timestamp: Date.now(),
  });

  const getReq = recStore.get(recordingId);
  getReq.onsuccess = () => {
    const existing = getReq.result;
    if (existing) {
      existing.sizeBytes = (existing.sizeBytes || 0) + blob.size;
      existing.chunkCount = Math.max(existing.chunkCount || 0, chunkIndex + 1);
      existing.updatedAt = Date.now();
      recStore.put(existing);
    }
  };

  await wrapTransaction(tx);
}

/**
 * Update recording metadata fields.
 */
export async function updateRecordingMetadata(recordingId, patch) {
  const db = await openDB();
  const tx = db.transaction(STORE_RECORDINGS, 'readwrite');
  const store = tx.objectStore(STORE_RECORDINGS);
  const existing = await wrapRequest(store.get(recordingId));
  if (!existing) {
    await wrapTransaction(tx);
    return null;
  }
  const updated = {
    ...existing,
    ...patch,
    updatedAt: Date.now(),
  };
  store.put(updated);
  await wrapTransaction(tx);
  return updated;
}

/**
 * Finalize a recording entry after stop/completion.
 */
export async function finalizeRecording(recordingId, finalPatch = {}) {
  return updateRecordingMetadata(recordingId, {
    ...finalPatch,
    status: finalPatch.status || 'saved',
    completedAt: Date.now(),
  });
}

/**
 * Get one recording's metadata by ID.
 */
export async function getRecording(recordingId) {
  const db = await openDB();
  const tx = db.transaction(STORE_RECORDINGS, 'readonly');
  return wrapRequest(tx.objectStore(STORE_RECORDINGS).get(recordingId));
}

/**
 * List all recordings ordered newest first.
 */
export async function getAllRecordings() {
  const db = await openDB();
  const tx = db.transaction(STORE_RECORDINGS, 'readonly');
  const all = await wrapRequest(tx.objectStore(STORE_RECORDINGS).getAll());
  return (all || []).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

/**
 * Reassemble a recording's Blob from ordered IndexedDB chunks on demand.
 */
export async function getRecordingBlob(recordingId) {
  const recording = await getRecording(recordingId);
  if (!recording) {
    throw new Error('Recording metadata not found.');
  }

  const db = await openDB();
  const tx = db.transaction(STORE_CHUNKS, 'readonly');
  const store = tx.objectStore(STORE_CHUNKS);
  const range = IDBKeyRange.bound([recordingId, 0], [recordingId, Number.MAX_SAFE_INTEGER]);

  const parts = [];
  await new Promise((resolve, reject) => {
    const cursorReq = store.openCursor(range);
    cursorReq.onsuccess = (event) => {
      const cursor = event.target.result;
      if (cursor) {
        if (cursor.value && cursor.value.data) {
          parts.push(cursor.value.data);
        }
        cursor.continue();
      } else {
        resolve();
      }
    };
    cursorReq.onerror = () => reject(cursorReq.error || new Error('Failed reading chunks.'));
  });

  if (parts.length === 0) {
    throw new Error('No recorded media chunks found for this entry.');
  }

  return new Blob(parts, { type: recording.mimeType || 'video/webm' });
}

/**
 * Delete a recording and all of its stored chunks.
 */
export async function deleteRecording(recordingId) {
  const db = await openDB();
  const tx = db.transaction([STORE_RECORDINGS, STORE_CHUNKS], 'readwrite');
  const recStore = tx.objectStore(STORE_RECORDINGS);
  const chunkStore = tx.objectStore(STORE_CHUNKS);

  recStore.delete(recordingId);
  const range = IDBKeyRange.bound([recordingId, 0], [recordingId, Number.MAX_SAFE_INTEGER]);
  chunkStore.delete(range);

  await wrapTransaction(tx);
}

/**
 * Recover any interrupted recordings left in 'recording'/'paused' state after a crash.
 */
export async function recoverInterruptedRecordings() {
  const all = await getAllRecordings();
  const recovered = [];
  for (const rec of all) {
    if (rec.status === 'recording' || rec.status === 'paused' || rec.status === 'processing') {
      if ((rec.chunkCount || 0) > 0 && (rec.sizeBytes || 0) > 0) {
        const updated = await updateRecordingMetadata(rec.id, {
          status: 'saved',
          recoveredFromCrash: true,
          completedAt: rec.updatedAt || Date.now(),
        });
        recovered.push(updated);
      } else {
        await deleteRecording(rec.id);
      }
    }
  }
  return recovered;
}

/**
 * Check available storage estimate.
 */
export async function getStorageEstimate() {
  if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.estimate) {
    try {
      const est = await navigator.storage.estimate();
      return {
        usage: est.usage || 0,
        quota: est.quota || 0,
        available: Math.max(0, (est.quota || 0) - (est.usage || 0)),
      };
    } catch {
      return { usage: 0, quota: 0, available: 0 };
    }
  }
  return { usage: 0, quota: 0, available: 0 };
}

/**
 * Load user settings from chrome.storage.local merged with defaults.
 */
export async function getSettings() {
  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
    const result = await chrome.storage.local.get(SETTINGS_KEY);
    return { ...DEFAULT_SETTINGS, ...(result[SETTINGS_KEY] || {}) };
  }
  return { ...DEFAULT_SETTINGS };
}

let settingsWriteQueue = Promise.resolve();

/**
 * Persist partial or full settings to chrome.storage.local (serialized to avoid concurrent write races).
 */
export function saveSettings(partial) {
  const task = settingsWriteQueue.then(async () => {
    const current = await getSettings();
    const merged = { ...current, ...partial };
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      await chrome.storage.local.set({ [SETTINGS_KEY]: merged });
    }
    return merged;
  });
  settingsWriteQueue = task.catch(() => {});
  return task;
}

/**
 * Reset settings to defaults.
 */
export async function resetSettings() {
  const defaults = { ...DEFAULT_SETTINGS };
  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
    await chrome.storage.local.set({ [SETTINGS_KEY]: defaults });
  }
  return defaults;
}
