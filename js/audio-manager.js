/**
 * AudioMixer
 * Combines Chrome Tab audio, System/Desktop audio, and Microphone audio
 * via Web Audio API without echo or duplicate tracks.
 */
export class AudioMixer {
  constructor() {
    this.audioContext = null;
    this.destination = null;
    this.sources = [];
    this.addedTrackIds = new Set();
    this.micStream = null;
    this.hasTabOrSystemAudio = false;
    this.hasMicAudio = false;
    this.warnings = [];
    this._onMicEnded = null;
  }

  /**
   * Initialize AudioContext and mix available audio tracks.
   *
   * @param {Object} params
   * @param {MediaStream|null} params.captureStream - Display/tab capture stream
   * @param {'tab'|'screen'|'window'} params.sourceType
   * @param {'tab'|'desktop'} [params.streamOrigin] - Actual capture API origin
   * @param {MediaStream|null} params.micStream - Microphone stream
   * @param {boolean} params.captureSourceAudio - Whether user enabled tab/system audio
   * @param {boolean} params.micEnabled - Whether user enabled microphone
   * @param {Function} [params.onMicEnded] - Called if microphone disconnects mid-recording
   */
  async setup({
    captureStream,
    sourceType,
    streamOrigin = 'desktop',
    micStream,
    captureSourceAudio = true,
    micEnabled = false,
    onMicEnded = null,
  }) {
    this._onMicEnded = onMicEnded;
    this.micStream = micStream || null;
    this.warnings = [];
    this.hasTabOrSystemAudio = false;
    this.hasMicAudio = false;

    const sourceAudioTracks = captureStream ? captureStream.getAudioTracks() : [];
    const micAudioTracks = micStream ? micStream.getAudioTracks() : [];

    const useSourceAudio = captureSourceAudio && sourceAudioTracks.length > 0;
    const useMicAudio = micEnabled && micAudioTracks.length > 0;

    if (captureSourceAudio && sourceAudioTracks.length === 0) {
      if (sourceType === 'tab') {
        this.warnings.push('No tab audio track was captured (tab may have no audio or permission was unavailable).');
      } else if (sourceType === 'window') {
        this.warnings.push('Window audio was not shared or is unsupported for this window on your OS.');
      } else {
        this.warnings.push('System audio was not shared in the screen picker. Recording video without system audio.');
      }
    }

    if (micEnabled && micAudioTracks.length === 0) {
      this.warnings.push('Microphone was enabled, but no microphone audio track could be acquired.');
    }

    // If no audio tracks at all, return empty list cleanly (video-only recording).
    if (!useSourceAudio && !useMicAudio) {
      return {
        mixedAudioTracks: [],
        hasTabOrSystemAudio: false,
        hasMicAudio: false,
        warnings: [...this.warnings],
      };
    }

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
      throw new Error('Web Audio API (AudioContext) is unavailable.');
    }
    this.audioContext = new AudioCtx({ latencyHint: 'interactive' });
    if (this.audioContext.state !== 'running') {
      await this.audioContext.resume();
    }

    this.destination = this.audioContext.createMediaStreamDestination();

    if (useSourceAudio) {
      // Take only the primary source audio track to prevent duplicate/summed tracks
      for (const track of sourceAudioTracks.slice(0, 1)) {
        if (this.addedTrackIds.has(track.id)) continue;
        this.addedTrackIds.add(track.id);

        const singleStream = new MediaStream([track]);
        const sourceNode = this.audioContext.createMediaStreamSource(singleStream);
        const gainNode = this.audioContext.createGain();
        gainNode.gain.value = 1.0;

        sourceNode.connect(gainNode);
        gainNode.connect(this.destination);

        // ONLY chrome.tabCapture (streamOrigin === 'tab') mutes local tab playback by design.
        // desktopCapture streams (even tab-sharing via desktop picker or screen/window share)
        // remain unmuted locally, so routing them to audioContext.destination would double/echo audio.
        if (streamOrigin === 'tab') {
          gainNode.connect(this.audioContext.destination);
        }

        this.sources.push({ kind: 'source', track, sourceNode, gainNode });
        this.hasTabOrSystemAudio = true;
      }
    }

    if (useMicAudio) {
      // Take only the primary live microphone track so mic audio is never duplicated
      for (const track of micAudioTracks.slice(0, 1)) {
        if (this.addedTrackIds.has(track.id)) continue;
        this.addedTrackIds.add(track.id);
        track.enabled = true;

        const singleStream = new MediaStream([track]);
        const sourceNode = this.audioContext.createMediaStreamSource(singleStream);
        const gainNode = this.audioContext.createGain();
        gainNode.gain.value = 1.0;

        // Microphone is routed ONLY to recording destination, NEVER to speakers (prevents self-echo).
        sourceNode.connect(gainNode);
        gainNode.connect(this.destination);

        track.addEventListener('ended', () => {
          this.hasMicAudio = false;
          try {
            sourceNode.disconnect();
            gainNode.disconnect();
          } catch {
            // Ignore already-disconnected errors
          }
          if (typeof this._onMicEnded === 'function') {
            this._onMicEnded();
          }
        });

        this.sources.push({ kind: 'mic', track, sourceNode, gainNode });
        this.hasMicAudio = true;
      }
    }

    return {
      mixedAudioTracks: this.destination.stream.getAudioTracks(),
      hasTabOrSystemAudio: this.hasTabOrSystemAudio,
      hasMicAudio: this.hasMicAudio,
      warnings: [...this.warnings],
    };
  }

  /**
   * Mute or unmute microphone gain dynamically without stopping the stream.
   */
  setMicMuted(muted) {
    for (const item of this.sources) {
      if (item.kind === 'mic' && item.gainNode) {
        item.gainNode.gain.value = muted ? 0 : 1;
      }
    }
  }

  /**
   * Clean up AudioContext nodes and stop microphone tracks.
   */
  async cleanup() {
    for (const item of this.sources) {
      try {
        item.sourceNode.disconnect();
        item.gainNode.disconnect();
      } catch {
        // Ignore cleanup errors
      }
    }
    this.sources = [];
    this.addedTrackIds.clear();

    if (this.micStream) {
      for (const track of this.micStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore
        }
      }
      this.micStream = null;
    }

    if (this.audioContext) {
      try {
        if (this.audioContext.state !== 'closed') {
          await this.audioContext.close();
        }
      } catch {
        // Ignore
      }
      this.audioContext = null;
    }
    this.destination = null;
  }
}
