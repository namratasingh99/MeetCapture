import {
  MSG,
  applyTheme,
  formatBytes,
  formatDateTime,
  formatDuration,
} from '../js/constants.js';
import {
  deleteRecording,
  getAllRecordings,
  getRecordingBlob,
  getSettings,
  getStorageEstimate,
} from '../js/storage-manager.js';
import { downloadRecording } from '../js/download-manager.js';

let settings = {};
let allRecordings = [];
let activePreviewUrl = null;
let activePreviewId = null;

const storagePill = document.getElementById('storage-pill');
const searchInput = document.getElementById('search-input');
const typeFilter = document.getElementById('type-filter');
const errorBox = document.getElementById('rec-error');
const previewCard = document.getElementById('preview-card');
const previewTitle = document.getElementById('preview-title');
const previewMeta = document.getElementById('preview-meta');
const previewVideo = document.getElementById('preview-video');
const previewDownload = document.getElementById('preview-download');
const recordingsGrid = document.getElementById('recordings-grid');
const emptyState = document.getElementById('empty-state');

function showError(msg) {
  if (!msg) {
    errorBox.classList.add('hidden');
    errorBox.textContent = '';
    return;
  }
  errorBox.textContent = msg;
  errorBox.classList.remove('hidden');
}

function closePreview() {
  previewVideo.pause();
  previewVideo.removeAttribute('src');
  previewVideo.load();
  if (activePreviewUrl) {
    URL.revokeObjectURL(activePreviewUrl);
    activePreviewUrl = null;
  }
  activePreviewId = null;
  previewCard.classList.add('hidden');
}

async function openPreview(rec) {
  showError('');
  closePreview();
  try {
    const blob = await getRecordingBlob(rec.id);
    activePreviewUrl = URL.createObjectURL(blob);
    activePreviewId = rec.id;
    previewTitle.textContent = rec.filename;
    previewMeta.textContent = `${rec.sourceLabel || rec.sourceType} • ${formatDuration(rec.durationMs)} • ${formatBytes(rec.sizeBytes)} • ${formatDateTime(rec.createdAt)}`;
    previewVideo.src = activePreviewUrl;
    previewCard.classList.remove('hidden');
    previewCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    showError(`Unable to preview recording: ${err.message}`);
  }
}

async function updateStorageDisplay() {
  const est = await getStorageEstimate();
  if (est.quota > 0) {
    storagePill.textContent = `Local IndexedDB: ${formatBytes(est.usage)} used of ${formatBytes(est.quota)}`;
  } else {
    storagePill.textContent = 'Local IndexedDB Storage';
  }
}

function getFilteredRecordings() {
  const q = searchInput.value.trim().toLowerCase();
  const filter = typeFilter.value;
  return allRecordings.filter((rec) => {
    if (filter === 'meet' && !rec.isGoogleMeet) return false;
    if (filter !== 'all' && filter !== 'meet' && rec.sourceType !== filter) return false;
    if (q) {
      const hay = `${rec.filename} ${rec.title} ${rec.tabTitle} ${rec.sourceLabel}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function renderList() {
  const items = getFilteredRecordings();
  recordingsGrid.innerHTML = '';

  if (allRecordings.length === 0) {
    emptyState.classList.remove('hidden');
    return;
  }
  emptyState.classList.add('hidden');

  if (items.length === 0) {
    recordingsGrid.innerHTML =
      '<p class="card-sub">No recordings match your current search or filter.</p>';
    return;
  }

  items.forEach((rec) => {
    const card = document.createElement('article');
    card.className = 'rec-card';

    const head = document.createElement('div');
    head.className = 'rec-card-head';

    const badges = document.createElement('div');
    badges.className = 'rec-badges';
    if (rec.isGoogleMeet) {
      const b = document.createElement('span');
      b.className = 'type-badge meet';
      b.textContent = 'Google Meet';
      badges.appendChild(b);
    }
    const srcBadge = document.createElement('span');
    srcBadge.className = 'type-badge';
    srcBadge.textContent = rec.sourceLabel || rec.sourceType;
    badges.appendChild(srcBadge);

    const audioDesc = [];
    if (rec.hasSystemAudio) audioDesc.push(rec.sourceType === 'tab' ? 'Tab Audio' : 'Sys Audio');
    if (rec.hasMicAudio) audioDesc.push('Mic');
    const audioBadge = document.createElement('span');
    audioBadge.className = 'audio-badge';
    audioBadge.textContent = audioDesc.length > 0 ? audioDesc.join(' + ') : 'Video Only';
    badges.appendChild(audioBadge);

    const name = document.createElement('div');
    name.className = 'rec-name';
    name.textContent = rec.filename;

    const details = document.createElement('div');
    details.className = 'rec-details';
    details.innerHTML = `
      <span>Duration: <strong>${formatDuration(rec.durationMs)}</strong></span>
      <span>Size: <strong>${formatBytes(rec.sizeBytes)}</strong></span>
      <span>Date: <strong>${formatDateTime(rec.createdAt)}</strong></span>
      <span>Quality: <strong>${rec.quality || '1080p'} @ ${rec.frameRate || 30}fps</strong></span>
    `;

    head.appendChild(badges);
    head.appendChild(name);
    head.appendChild(details);

    const actions = document.createElement('div');
    actions.className = 'rec-card-actions';

    const btnPrev = document.createElement('button');
    btnPrev.className = 'btn btn-secondary btn-sm';
    btnPrev.textContent = 'Preview';
    btnPrev.addEventListener('click', () => openPreview(rec));

    const btnDl = document.createElement('button');
    btnDl.className = 'btn btn-primary btn-sm';
    btnDl.textContent = 'Download';
    btnDl.addEventListener('click', async () => {
      showError('');
      btnDl.disabled = true;
      btnDl.textContent = 'Exporting...';
      try {
        await downloadRecording(rec.id, { saveAs: settings.saveAsPrompt });
      } catch (err) {
        showError(err.message);
      } finally {
        btnDl.disabled = false;
        btnDl.textContent = 'Download';
      }
    });

    const btnDel = document.createElement('button');
    btnDel.className = 'btn btn-ghost btn-sm';
    btnDel.style.color = 'var(--danger)';
    btnDel.style.marginLeft = 'auto';
    btnDel.textContent = 'Delete';
    btnDel.addEventListener('click', async () => {
      if (!confirm(`Delete "${rec.filename}" permanently from local storage?`)) return;
      if (activePreviewId === rec.id) closePreview();
      await deleteRecording(rec.id);
      chrome.runtime.sendMessage(
        { type: MSG.RECORDING_DELETED, payload: { recordingId: rec.id } },
        () => void chrome.runtime.lastError
      );
      await loadRecordings();
    });

    actions.appendChild(btnPrev);
    actions.appendChild(btnDl);
    actions.appendChild(btnDel);

    card.appendChild(head);
    card.appendChild(actions);
    recordingsGrid.appendChild(card);
  });
}

async function loadRecordings() {
  allRecordings = await getAllRecordings();
  await updateStorageDisplay();
  renderList();
}

previewDownload.addEventListener('click', async () => {
  if (!activePreviewId) return;
  try {
    await downloadRecording(activePreviewId, { saveAs: settings.saveAsPrompt });
  } catch (err) {
    showError(err.message);
  }
});

document.getElementById('preview-close').addEventListener('click', closePreview);
searchInput.addEventListener('input', renderList);
typeFilter.addEventListener('change', renderList);

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === MSG.RECORDINGS_CHANGED) {
    loadRecordings();
  }
});

async function init() {
  settings = await getSettings();
  applyTheme(settings.theme);
  await loadRecordings();

  const params = new URLSearchParams(window.location.search);
  const targetId = params.get('id');
  if (targetId) {
    const found = allRecordings.find((r) => r.id === targetId);
    if (found) openPreview(found);
  }
}

init();
