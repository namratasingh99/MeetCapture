import {
  RECORDING_STATUS,
  RESOLUTION_PRESETS,
  SOURCE_LABELS,
  buildFilename,
  resolveMimeType,
} from './constants.js';
import { AudioMixer } from './audio-manager.js';
import {
  createRecordingSession,
  finalizeRecording,
  formatStorageError,
  getStorageEstimate,
  saveChunk,
  updateRecordingMetadata,
} from './storage-manager.js';

export class MeetCaptureRecorder {
  constructor({ onStatusChange }) {
    this.onStatusChange = onStatusChange || (() => {});
    this.status = RECORDING_STATUS.READY;
    this.recordingId = null;
    this.filename = null;
    this.sourceType = null;
    this.isGoogleMeet = false;
    this.tabTitle = '';
    this.tabUrl = '';
    this.mimeType = '';

    this.captureStream = null;
    this.combinedStream = null;
    this.mediaRecorder = null;
    this.audioMixer = null;

    this.chunkIndex = 0;
    this.totalBytes = 0;
    this.writeQueue = Promise.resolve();
    this.storageError = null;

    this.elapsedBeforePauseMs = 0;
    this.activeSegmentStartMs = 0;
    this.timerInterval = null;
    this.warnings = [];
    this.hasMicAudio = false;
    this.hasSystemAudio = false;
    this.displaySurface = '';
    this.sessionToken = 0;
    this.isStopping = false;
  }

  getElapsedMs() {
    if (this.status === RECORDING_STATUS.RECORDING && this.activeSegmentStartMs > 0) {
      return this.elapsedBeforePauseMs + (Date.now() - this.activeSegmentStartMs);
    }
    if (this.status === RECORDING_STATUS.PAUSED) {
      return this.elapsedBeforePauseMs;
    }
    return 0;
  }

  getStateSnapshot(extra = {}) {
    return {
      status: this.status,
      sessionToken: this.sessionToken,
      recordingId: this.recordingId,
      filename: this.filename,
      sourceType: this.sourceType,
      displaySurface: this.displaySurface,
      isGoogleMeet: this.isGoogleMeet,
      tabTitle: this.tabTitle,
      mimeType: this.mimeType,
      elapsedMs: this.getElapsedMs(),
      sizeBytes: this.totalBytes,
      chunkCount: this.chunkIndex,
      hasMicAudio: this.hasMicAudio,
      hasSystemAudio: this.hasSystemAudio,
      warnings: [...this.warnings],
      ...extra,
    };
  }

  _emit(extra = {}) {
    this.onStatusChange(this.getStateSnapshot(extra));
  }

  _startTimerLoop(token) {
    this._stopTimerLoop();
    this.timerInterval = setInterval(() => {
      if (this.sessionToken === token && this.status === RECORDING_STATUS.RECORDING) {
        this._emit();
      }
    }, 500);
  }

  _stopTimerLoop() {
    if (this.timerInterval) {
      clearInterval(this.timerInterval);
      this.timerInterval = null;
    }
  }

  /**
   * Start a new recording from an acquired Chrome streamId.
   */
  async start({
    streamId,
    streamOrigin = 'desktop', // 'tab' | 'desktop'
    canRequestAudioTrack = true,
    sourceType,
    isGoogleMeet = false,
    tabTitle = '',
    tabUrl = '',
    settings,
  }) {
    if (this.status === RECORDING_STATUS.RECORDING || this.status === RECORDING_STATUS.PAUSED) {
      throw new Error('A recording is already in progress.');
    }

    await this._cleanupStreams();
    this._resetFields();
    const myToken = ++this.sessionToken;
    this.sourceType = sourceType;
    this.isGoogleMeet = Boolean(isGoogleMeet);
    this.tabTitle = tabTitle || '';
    this.tabUrl = tabUrl || '';

    const mimeType = resolveMimeType(settings.videoFormat);
    if (mimeType === null) {
      throw new Error('MediaRecorder API is not supported in this browser.');
    }
    this.mimeType = mimeType || 'video/webm';

    // Check available storage before starting
    const estimate = await getStorageEstimate();
    if (estimate.quota > 0 && estimate.available < 25 * 1024 * 1024) {
      throw new Error(
        'Insufficient local storage space (less than 25 MB available). Free disk space or delete old recordings.'
      );
    }

    const preset = RESOLUTION_PRESETS[settings.videoQuality] || RESOLUTION_PRESETS['1080p'];
    const fps = Number(settings.frameRate) || 30;
    const requestSourceAudio =
      sourceType === 'tab'
        ? Boolean(settings.tabAudioEnabled)
        : Boolean(settings.systemAudioEnabled) && Boolean(canRequestAudioTrack);

    const videoMandatory = {
      chromeMediaSource: streamOrigin,
      chromeMediaSourceId: streamId,
      maxFrameRate: fps,
    };
    if (preset.width && preset.height) {
      videoMandatory.maxWidth = preset.width;
      videoMandatory.maxHeight = preset.height;
    }

    const constraints = {
      video: { mandatory: videoMandatory },
      audio: requestSourceAudio
        ? {
            mandatory: {
              chromeMediaSource: streamOrigin,
              chromeMediaSourceId: streamId,
            },
          }
        : false,
    };

    try {
      this.captureStream = await navigator.mediaDevices.getUserMedia(constraints);
    } catch (err) {
      await this._cleanupStreams();
      this.status = RECORDING_STATUS.READY;
      throw new Error(this._friendlyCaptureError(err, sourceType));
    }

    const videoTracks = this.captureStream.getVideoTracks();
    if (!videoTracks || videoTracks.length === 0) {
      this._cleanupStreams();
      throw new Error('No video track was returned by the selected capture source.');
    }

    try {
      const vtSettings = videoTracks[0].getSettings ? videoTracks[0].getSettings() : {};
      this.displaySurface = vtSettings.displaySurface || '';
      if (sourceType === 'screen' && this.displaySurface && this.displaySurface !== 'monitor') {
        this.warnings.push(
          `Expected complete monitor capture, but browser returned surface "${this.displaySurface}".`
        );
      }
    } catch {
      this.displaySurface = '';
    }

    // Acquire microphone if requested via getUserMedia with constraint fallback & live track check
    let micStream = null;
    if (settings.micEnabled) {
      try {
        const audioConstraints = {
          echoCancellation: Boolean(settings.echoCancellation),
          noiseSuppression: Boolean(settings.noiseSuppression),
          autoGainControl: Boolean(settings.autoGainControl),
        };
        if (settings.selectedMicId && settings.selectedMicId !== 'default') {
          audioConstraints.deviceId = { ideal: settings.selectedMicId };
        }
        try {
          micStream = await navigator.mediaDevices.getUserMedia({
            audio: audioConstraints,
            video: false,
          });
        } catch (primaryErr) {
          if (
            primaryErr?.name === 'OverconstrainedError' ||
            primaryErr?.name === 'NotFoundError' ||
            primaryErr?.name === 'ConstraintNotSatisfiedError'
          ) {
            micStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
          } else {
            throw primaryErr;
          }
        }

        const micTracks = micStream ? micStream.getAudioTracks() : [];
        const liveMic = micTracks.find((t) => t.readyState === 'live');
        if (!liveMic) {
          if (micStream) {
            micStream.getTracks().forEach((t) => t.stop());
            micStream = null;
          }
          throw new Error('Microphone stream returned no active audio track.');
        }
        liveMic.enabled = true;
      } catch (micErr) {
        const denied =
          micErr?.name === 'NotAllowedError' || micErr?.name === 'PermissionDeniedError';
        this.warnings.push(
          denied
            ? 'Microphone permission denied. Allow Microphone in Chrome site settings to record voice; recording continues without mic.'
            : `Microphone unavailable (${micErr?.name || 'Error'}: ${micErr?.message || 'disconnected'}). Recording continues without mic.`
        );
      }
    }

    // Mix audio tracks via AudioContext
    this.audioMixer = new AudioMixer();
    const audioWant =
      sourceType === 'tab' ? Boolean(settings.tabAudioEnabled) : Boolean(settings.systemAudioEnabled);
    const mixResult = await this.audioMixer.setup({
      captureStream: this.captureStream,
      sourceType,
      streamOrigin,
      micStream,
      captureSourceAudio: audioWant,
      micEnabled: Boolean(settings.micEnabled),
      onMicEnded: () => {
        this.hasMicAudio = false;
        this.warnings.push('Microphone disconnected during recording. Recording continues.');
        this._emit({ notice: 'Microphone disconnected — recording continues without mic.' });
      },
    });

    this.hasMicAudio = mixResult.hasMicAudio;
    this.hasSystemAudio = mixResult.hasTabOrSystemAudio;
    if (mixResult.warnings.length > 0) {
      this.warnings.push(...mixResult.warnings);
    }

    // Build final combined MediaStream (video + single mixed audio track)
    const mixedAudio = mixResult.mixedAudioTracks.slice(0, 1);
    const combinedTracks = [...videoTracks, ...mixedAudio];
    this.combinedStream = new MediaStream(combinedTracks);

    // Create recording session in IndexedDB
    const createdAt = Date.now();
    this.recordingId = `rec_${createdAt}_${Math.random().toString(36).slice(2, 8)}`;
    this.filename = buildFilename({
      pattern: settings.filenamePattern,
      sourceType,
      isGoogleMeet: this.isGoogleMeet,
      timestamp: createdAt,
    });

    await createRecordingSession({
      id: this.recordingId,
      filename: this.filename,
      title: this.tabTitle || SOURCE_LABELS[sourceType] || 'MeetCapture Recording',
      sourceType,
      sourceLabel: SOURCE_LABELS[sourceType] || sourceType,
      isGoogleMeet: this.isGoogleMeet,
      tabTitle: this.tabTitle,
      tabUrl: this.tabUrl,
      mimeType: this.mimeType,
      hasMicAudio: this.hasMicAudio,
      hasSystemAudio: this.hasSystemAudio,
      quality: settings.videoQuality,
      frameRate: fps,
      createdAt,
    });

    // Instantiate MediaRecorder with safe bitrate
    const recorderOptions = {};
    if (this.mimeType) {
      recorderOptions.mimeType = this.mimeType;
    }
    if (preset.bitrate) {
      recorderOptions.videoBitsPerSecond = preset.bitrate;
    }
    recorderOptions.audioBitsPerSecond = 128_000;

    try {
      this.mediaRecorder = new MediaRecorder(this.combinedStream, recorderOptions);
    } catch {
      // Fallback without explicit bitrates/mimeType if strict options rejected
      this.mediaRecorder = new MediaRecorder(this.combinedStream);
      this.mimeType = this.mediaRecorder.mimeType || 'video/webm';
    }

    this.mediaRecorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) {
        const idx = this.chunkIndex++;
        const blob = event.data;
        this.totalBytes += blob.size;
        const recId = this.recordingId;

        this.writeQueue = this.writeQueue
          .then(() => saveChunk(recId, idx, blob))
          .catch((err) => {
            const msg = formatStorageError(err);
            this.storageError = msg;
            this.warnings.push(msg);
            // Stop gracefully if IndexedDB quota is full
            if (!this.isStopping) {
              this.stop('storage_error').catch(() => {});
            }
          });
      }
    };

    this.mediaRecorder.onerror = (event) => {
      const errMsg = event.error ? event.error.message : 'MediaRecorder encountered an unexpected error.';
      this.status = RECORDING_STATUS.ERROR;
      this._stopTimerLoop();
      this._emit({ error: errMsg });
      this._cleanupStreams().catch(() => {});
    };

    // Handle user clicking Chrome's "Stop sharing" button or closing the captured tab
    videoTracks[0].addEventListener('ended', () => {
      if (
        this.sessionToken === myToken &&
        !this.isStopping &&
        (this.status === RECORDING_STATUS.RECORDING || this.status === RECORDING_STATUS.PAUSED)
      ) {
        this.stop('source_ended').catch(() => {});
      }
    });

    // Start recording with 1-second chunk timeslice and verify MediaRecorder actually enters recording state
    this.mediaRecorder.start(1000);
    if (this.mediaRecorder.state !== 'recording') {
      await this._cleanupStreams();
      throw new Error('MediaRecorder failed to enter recording state.');
    }
    this.status = RECORDING_STATUS.RECORDING;
    this.activeSegmentStartMs = Date.now();
    this.elapsedBeforePauseMs = 0;
    this._startTimerLoop(myToken);
    this._emit();

    return this.getStateSnapshot();
  }

  pause() {
    if (!this.mediaRecorder || this.status !== RECORDING_STATUS.RECORDING) {
      return this.getStateSnapshot();
    }
    if (this.mediaRecorder.state === 'recording') {
      this.elapsedBeforePauseMs += Date.now() - this.activeSegmentStartMs;
      this.activeSegmentStartMs = 0;
      this.mediaRecorder.pause();
      this.status = RECORDING_STATUS.PAUSED;
      this._stopTimerLoop();
      this._emit();
    }
    return this.getStateSnapshot();
  }

  resume() {
    if (!this.mediaRecorder || this.status !== RECORDING_STATUS.PAUSED) {
      return this.getStateSnapshot();
    }
    // Start timer loop again on resume
    if (this.mediaRecorder.state === 'paused') {
      this.mediaRecorder.resume();
      this.activeSegmentStartMs = Date.now();
      this.status = RECORDING_STATUS.RECORDING;
      this._startTimerLoop(this.sessionToken);
      this._emit();
    }
    return this.getStateSnapshot();
  }

  async stop(reason = 'user_stop') {
    if (this.isStopping) {
      return this.getStateSnapshot();
    }
    if (!this.mediaRecorder || (this.status !== RECORDING_STATUS.RECORDING && this.status !== RECORDING_STATUS.PAUSED)) {
      return this.getStateSnapshot();
    }

    this.isStopping = true;
    const finalElapsedMs = this.getElapsedMs();
    this.elapsedBeforePauseMs = finalElapsedMs;
    this.activeSegmentStartMs = 0;
    this._stopTimerLoop();

    this.status = RECORDING_STATUS.PROCESSING;
    this._emit({ stopReason: reason });

    try {
      await new Promise((resolve) => {
        if (!this.mediaRecorder || this.mediaRecorder.state === 'inactive') {
          resolve();
          return;
        }
        const onStopped = () => resolve();
        this.mediaRecorder.addEventListener('stop', onStopped, { once: true });
        try {
          if (this.mediaRecorder.state === 'recording') {
            this.mediaRecorder.requestData();
          }
          this.mediaRecorder.stop();
        } catch {
          resolve();
        }
        // Safety timeout in case MediaRecorder stop never fires
        setTimeout(resolve, 4000);
      });

      // Wait for all pending IndexedDB chunk writes
      await this.writeQueue;

      if (this.storageError) {
        await updateRecordingMetadata(this.recordingId, {
          durationMs: finalElapsedMs,
          sizeBytes: this.totalBytes,
          chunkCount: this.chunkIndex,
          status: this.totalBytes > 0 ? 'saved' : 'error',
        });
        this.status = RECORDING_STATUS.ERROR;
        const errSnapshot = this.getStateSnapshot({
          error: this.storageError,
          stopReason: reason,
        });
        await this._cleanupStreams();
        this._emit(errSnapshot);
        return errSnapshot;
      }

      if (this.totalBytes === 0) {
        throw new Error('Recording ended with 0 bytes captured.');
      }

      const finalized = await finalizeRecording(this.recordingId, {
        durationMs: finalElapsedMs,
        sizeBytes: this.totalBytes,
        chunkCount: this.chunkIndex,
        mimeType: this.mimeType,
        displaySurface: this.displaySurface,
        hasMicAudio: this.hasMicAudio,
        hasSystemAudio: this.hasSystemAudio,
        status: 'saved',
      });

      // Reset active session counters so live timer immediately returns to 00:00:00
      this.elapsedBeforePauseMs = 0;
      this.activeSegmentStartMs = 0;
      this.totalBytes = 0;
      this.chunkIndex = 0;
      this.status = RECORDING_STATUS.SAVED;
      const savedSnapshot = this.getStateSnapshot({
        elapsedMs: 0,
        savedRecording: finalized,
        stopReason: reason,
      });
      await this._cleanupStreams();
      this._emit(savedSnapshot);
      this.status = RECORDING_STATUS.READY;
      this.recordingId = null;
      return savedSnapshot;
    } catch (err) {
      this.elapsedBeforePauseMs = 0;
      this.activeSegmentStartMs = 0;
      this.status = RECORDING_STATUS.ERROR;
      const errSnapshot = this.getStateSnapshot({
        elapsedMs: 0,
        error: err.message || 'Failed to finalize recording.',
        stopReason: reason,
      });
      await this._cleanupStreams();
      this._emit(errSnapshot);
      return errSnapshot;
    } finally {
      this.isStopping = false;
    }
  }

  _friendlyCaptureError(err, sourceType) {
    const name = err?.name || '';
    const msg = err?.message || '';
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      return `Permission to capture ${SOURCE_LABELS[sourceType] || 'source'} was denied or cancelled.`;
    }
    if (name === 'AbortError' || name === 'NotReadableError') {
      return 'Could not read from the selected capture source. Ensure the tab or window is still open and try again.';
    }
    if (name === 'InvalidStateError') {
      return 'Capture stream ID expired or was invalid. Please start recording again.';
    }
    return msg || 'Failed to start media capture.';
  }

  async _cleanupStreams() {
    if (this.audioMixer) {
      await this.audioMixer.cleanup();
      this.audioMixer = null;
    }
    if (this.captureStream) {
      for (const track of this.captureStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore
        }
      }
      this.captureStream = null;
    }
    if (this.combinedStream) {
      for (const track of this.combinedStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore
        }
      }
      this.combinedStream = null;
    }
    if (this.mediaRecorder) {
      this.mediaRecorder.ondataavailable = null;
      this.mediaRecorder.onerror = null;
      this.mediaRecorder = null;
    }
  }

  _resetFields() {
    this._stopTimerLoop();
    this.recordingId = null;
    this.filename = null;
    this.chunkIndex = 0;
    this.totalBytes = 0;
    this.writeQueue = Promise.resolve();
    this.storageError = null;
    this.elapsedBeforePauseMs = 0;
    this.activeSegmentStartMs = 0;
    this.warnings = [];
    this.hasMicAudio = false;
    this.hasSystemAudio = false;
    this.displaySurface = '';
    this.isStopping = false;
  }
}
