import {
  MSG,
  RECORDING_STATUS,
  SOURCE_LABELS,
  formatBytes,
  formatDuration,
} from './constants.js';

/**
 * Always-on-Top Document Picture-in-Picture Floating Control Panel.
 * Runs from a persistent Window (dashboard.html or floating-controls.html)
 * so the PiP panel stays WS_EX_TOPMOST above Chrome tabs and other Windows apps.
 */
export class PipControlsManager {
  constructor({ onClose = null, onOpen = null } = {}) {
    this.pipWin = null;
    this.onClose = onClose;
    this.onOpen = onOpen;
    this.state = {
      status: RECORDING_STATUS.READY,
      elapsedMs: 0,
      sizeBytes: 0,
      sourceType: 'tab',
      isGoogleMeet: false,
    };
    this.syncedAt = Date.now();
    this.tickInterval = null;
    this.autoCloseTimer = null;
    this.waitingForStart = false;
    this.els = null;
  }

  static isSupported() {
    return typeof window !== 'undefined' && 'documentPictureInPicture' in window;
  }

  isOpen() {
    return Boolean(this.pipWin && !this.pipWin.closed);
  }

  /**
   * Open (or reuse) the Document PiP window. MUST be called within transient user activation.
   */
  async open({ initialStatus = RECORDING_STATUS.WAITING_PERMISSION, sourceType = 'tab', theme = 'dark' } = {}) {
    if (!PipControlsManager.isSupported()) {
      return { ok: false, reason: 'unsupported' };
    }

    if (this.isOpen()) {
      this._render();
      return { ok: true, reused: true };
    }

    // Reuse existing Chrome PiP window if attached on window.documentPictureInPicture
    if (window.documentPictureInPicture.window && !window.documentPictureInPicture.window.closed) {
      this.pipWin = window.documentPictureInPicture.window;
      this._mountUI(theme);
      this._render();
      return { ok: true, reused: true };
    }

    const pipWin = await window.documentPictureInPicture.requestWindow({
      width: 344,
      height: 150,
    });

    this.pipWin = pipWin;
    this.waitingForStart = initialStatus === RECORDING_STATUS.WAITING_PERMISSION;
    this.state = {
      ...this.state,
      status: initialStatus,
      sourceType,
    };
    this._mountUI(theme);
    this._render();
    this._notifyBgPipActive(true);

    pipWin.addEventListener('pagehide', () => {
      this._cleanupTick();
      if (this.autoCloseTimer) {
        clearTimeout(this.autoCloseTimer);
        this.autoCloseTimer = null;
      }
      this.pipWin = null;
      this.els = null;
      this.waitingForStart = false;
      this._notifyBgPipActive(false);
      if (typeof this.onClose === 'function') {
        this.onClose();
      }
    });

    if (typeof this.onOpen === 'function') {
      this.onOpen(pipWin);
    }

    return { ok: true, reused: false };
  }

  close() {
    if (this.autoCloseTimer) {
      clearTimeout(this.autoCloseTimer);
      this.autoCloseTimer = null;
    }
    this._cleanupTick();
    this.waitingForStart = false;
    if (this.isOpen()) {
      try {
        this.pipWin.close();
      } catch {
        // Ignore
      }
    }
    this.pipWin = null;
    this.els = null;
    this._notifyBgPipActive(false);
  }

  updateState(nextState) {
    this.state = { ...this.state, ...nextState };
    this.syncedAt = Date.now();

    const st = this.state.status;
    if (st === RECORDING_STATUS.RECORDING || st === RECORDING_STATUS.PAUSED) {
      this.waitingForStart = false;
    }

    // If user cancelled Chrome picker while waiting to start, close PiP immediately
    if (this.waitingForStart && st === RECORDING_STATUS.READY) {
      this.close();
      return;
    }

    if (this.isOpen()) {
      this._render();
    }
  }

  _sendBg(type, payload = {}) {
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

  _notifyBgPipActive(active) {
    try {
      chrome.runtime.sendMessage(
        { type: MSG.PIP_STATUS_CHANGED, payload: { active: Boolean(active) } },
        () => void chrome.runtime.lastError
      );
    } catch {
      // Ignore
    }
  }

  _mountUI(theme = 'dark') {
    const doc = this.pipWin.document;
    doc.title = 'MeetCapture Controls';
    doc.documentElement.setAttribute('data-theme', theme || 'dark');

    doc.head.innerHTML = `
      <style>
        :root, :root[data-theme="dark"] {
          --bg: #111318; --bg2: #1B1F27; --border: rgba(255,255,255,0.12);
          --accent: #7768FF; --success: #20C997; --danger: #FF4D5A; --warn: #F59E0B;
          --text: #FFFFFF; --muted: #A1A9B8;
        }
        :root[data-theme="midnight"] {
          --bg: #090C12; --bg2: #121722; --border: rgba(148,163,184,0.18);
          --accent: #7768FF; --success: #20C997; --danger: #FF4D5A; --warn: #F59E0B;
          --text: #FFFFFF; --muted: #9FB0C7;
        }
        :root[data-theme="light"] {
          --bg: #F4F6FA; --bg2: #FFFFFF; --border: rgba(17,19,24,0.14);
          --accent: #6857F5; --success: #12A87B; --danger: #E63B48; --warn: #D98607;
          --text: #111318; --muted: #4A5263;
        }
        * { box-sizing: border-box; font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; }
        html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: var(--bg); color: var(--text); }
        .hidden { display: none !important; }
        .shell { height: 100%; padding: 11px 13px; display: flex; flex-direction: column; justify-content: space-between; gap: 7px; }
        .top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
        .left { display: flex; align-items: center; gap: 6px; min-width: 0; }
        .pill {
          display: inline-flex; align-items: center; gap: 5px;
          padding: 3px 8px; border-radius: 999px; font-size: 11px; font-weight: 800; letter-spacing: 0.05em;
          background: rgba(255,77,90,0.16); color: var(--danger); border: 1px solid rgba(255,77,90,0.45);
        }
        .pill .dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
        .pill.recording .dot { animation: blink 1.1s infinite ease-in-out; }
        .pill.paused, .pill.waiting_permission { background: rgba(245,158,11,0.16); color: var(--warn); border-color: rgba(245,158,11,0.45); }
        .pill.processing { background: rgba(119,104,255,0.16); color: var(--accent); border-color: rgba(119,104,255,0.45); }
        .pill.saved { background: rgba(32,201,151,0.16); color: var(--success); border-color: rgba(32,201,151,0.45); }
        @keyframes blink { 0%,100%{opacity:1;transform:scale(1);} 50%{opacity:0.3;transform:scale(0.8);} }
        .src {
          font-size: 11px; font-weight: 600; color: var(--muted);
          background: var(--bg2); border: 1px solid var(--border);
          padding: 3px 7px; border-radius: 6px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
        }
        .timer { font-size: 19px; font-weight: 800; font-variant-numeric: tabular-nums; letter-spacing: 0.04em; flex-shrink: 0; }
        .sub { font-size: 11px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .actions { display: grid; grid-template-columns: 1fr 1.35fr; gap: 8px; }
        .btn {
          border: 1px solid transparent; border-radius: 8px; padding: 7px 10px;
          font-size: 12px; font-weight: 600; cursor: pointer; transition: 0.15s ease;
        }
        .btn:disabled { opacity: 0.45; cursor: not-allowed; }
        .btn-pause { background: var(--bg2); color: var(--text); border-color: var(--border); }
        .btn-resume { background: var(--accent); color: #FFFFFF; }
        .btn-stop { background: var(--danger); color: #FFFFFF; }
        .btn-lib { background: var(--success); color: #0b1613; }
        .done { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; font-weight: 600; color: var(--success); }
      </style>
    `;

    doc.body.innerHTML = `
      <div class="shell">
        <div class="top">
          <div class="left">
            <span id="pip-pill" class="pill recording">
              <span class="dot"></span>
              <span id="pip-pill-label">REC</span>
            </span>
            <span id="pip-source" class="src">Chrome Tab</span>
          </div>
          <div id="pip-timer" class="timer">00:00:00</div>
        </div>
        <div id="pip-sub" class="sub">Always on top</div>
        <div id="pip-actions" class="actions">
          <button id="pip-pause" class="btn btn-pause" type="button">Pause</button>
          <button id="pip-resume" class="btn btn-resume hidden" type="button">Resume</button>
          <button id="pip-stop" class="btn btn-stop" type="button">Stop Recording</button>
        </div>
        <div id="pip-done" class="done hidden">
          <span id="pip-done-msg">Recording saved locally</span>
          <button id="pip-open-lib" class="btn btn-lib" type="button">Library</button>
        </div>
      </div>
    `;

    this.els = {
      pill: doc.getElementById('pip-pill'),
      pillLabel: doc.getElementById('pip-pill-label'),
      source: doc.getElementById('pip-source'),
      timer: doc.getElementById('pip-timer'),
      sub: doc.getElementById('pip-sub'),
      actions: doc.getElementById('pip-actions'),
      btnPause: doc.getElementById('pip-pause'),
      btnResume: doc.getElementById('pip-resume'),
      btnStop: doc.getElementById('pip-stop'),
      done: doc.getElementById('pip-done'),
      doneMsg: doc.getElementById('pip-done-msg'),
      btnLib: doc.getElementById('pip-open-lib'),
    };

    this.els.btnPause.addEventListener('click', async () => {
      this.els.btnPause.disabled = true;
      await this._sendBg(MSG.PAUSE_RECORDING);
    });
    this.els.btnResume.addEventListener('click', async () => {
      this.els.btnResume.disabled = true;
      await this._sendBg(MSG.RESUME_RECORDING);
    });
    this.els.btnStop.addEventListener('click', async () => {
      this.els.btnStop.disabled = true;
      await this._sendBg(MSG.STOP_RECORDING);
    });
    this.els.btnLib.addEventListener('click', async () => {
      await this._sendBg(MSG.OPEN_PAGE, { path: 'recordings/recordings.html' });
      this.close();
    });
  }

  _updateTimerText() {
    if (!this.els) return;
    let ms = this.state.elapsedMs || 0;
    if (this.state.status === RECORDING_STATUS.RECORDING) {
      ms += Date.now() - this.syncedAt;
    }
    this.els.timer.textContent = formatDuration(ms);
  }

  _cleanupTick() {
    if (this.tickInterval) {
      clearInterval(this.tickInterval);
      this.tickInterval = null;
    }
  }

  _render() {
    if (!this.isOpen() || !this.els) return;
    const st = this.state.status || RECORDING_STATUS.READY;
    const srcName = SOURCE_LABELS[this.state.sourceType] || 'Capture';
    this.els.source.textContent = this.state.isGoogleMeet ? `${srcName} • Meet` : srcName;

    if (st === RECORDING_STATUS.WAITING_PERMISSION) {
      this.els.pill.className = 'pill waiting_permission';
      this.els.pillLabel.textContent = 'SHARE';
      this.els.actions.classList.remove('hidden');
      this.els.done.classList.add('hidden');
      this.els.btnPause.classList.remove('hidden');
      this.els.btnPause.disabled = true;
      this.els.btnResume.classList.add('hidden');
      this.els.btnStop.disabled = true;
      this.els.sub.textContent = 'Select source and click Share in Chrome dialog...';
    } else if (st === RECORDING_STATUS.RECORDING) {
      if (this.autoCloseTimer) {
        clearTimeout(this.autoCloseTimer);
        this.autoCloseTimer = null;
      }
      this.els.pill.className = 'pill recording';
      this.els.pillLabel.textContent = 'REC';
      this.els.actions.classList.remove('hidden');
      this.els.done.classList.add('hidden');
      this.els.btnPause.classList.remove('hidden');
      this.els.btnPause.disabled = false;
      this.els.btnResume.classList.add('hidden');
      this.els.btnStop.disabled = false;
      this.els.sub.textContent = `Always on top • ${formatBytes(this.state.sizeBytes)}`;
    } else if (st === RECORDING_STATUS.PAUSED) {
      if (this.autoCloseTimer) {
        clearTimeout(this.autoCloseTimer);
        this.autoCloseTimer = null;
      }
      this.els.pill.className = 'pill paused';
      this.els.pillLabel.textContent = 'PAUSED';
      this.els.actions.classList.remove('hidden');
      this.els.done.classList.add('hidden');
      this.els.btnPause.classList.add('hidden');
      this.els.btnResume.classList.remove('hidden');
      this.els.btnResume.disabled = false;
      this.els.btnStop.disabled = false;
      this.els.sub.textContent = `Paused • ${formatBytes(this.state.sizeBytes)}`;
    } else if (st === RECORDING_STATUS.PROCESSING) {
      this.els.pill.className = 'pill processing';
      this.els.pillLabel.textContent = 'SAVING';
      this.els.actions.classList.remove('hidden');
      this.els.done.classList.add('hidden');
      this.els.btnPause.disabled = true;
      this.els.btnResume.disabled = true;
      this.els.btnStop.disabled = true;
      this.els.sub.textContent = 'Saving WebM to IndexedDB...';
    } else if (st === RECORDING_STATUS.SAVED) {
      this.els.pill.className = 'pill saved';
      this.els.pillLabel.textContent = 'SAVED';
      this.els.actions.classList.add('hidden');
      this.els.done.classList.remove('hidden');
      const rec = this.state.savedRecording;
      this.els.doneMsg.textContent = rec ? `Saved (${formatDuration(rec.durationMs)})` : 'Recording saved';
      this.els.sub.textContent = rec?.filename || 'Closing controls...';
      if (!this.autoCloseTimer) {
        this.autoCloseTimer = setTimeout(() => this.close(), 1600);
      }
    } else if (st === RECORDING_STATUS.ERROR) {
      this.els.pill.className = 'pill paused';
      this.els.pillLabel.textContent = 'ERROR';
      this.els.actions.classList.add('hidden');
      this.els.done.classList.remove('hidden');
      this.els.doneMsg.textContent = this.state.error || 'Recording error';
      this.els.sub.textContent = 'Closing controls...';
      if (!this.autoCloseTimer) {
        this.autoCloseTimer = setTimeout(() => this.close(), 2600);
      }
    }

    this._updateTimerText();
    this._cleanupTick();
    if (st === RECORDING_STATUS.RECORDING) {
      this.tickInterval = setInterval(() => this._updateTimerText(), 250);
    }
  }
}
