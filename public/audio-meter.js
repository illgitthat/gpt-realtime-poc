function rms(analyser, buffer) {
  if (!analyser) return 0;
  analyser.getByteTimeDomainData(buffer);
  let sum = 0;
  for (let i = 0; i < buffer.length; i++) {
    const sample = (buffer[i] - 128) / 128;
    sum += sample * sample;
  }
  // Scale conversational RMS (~0.01–0.22) cleanly into [0, 1].
  return Math.min(1, Math.sqrt(sum / buffer.length) * 4.5);
}

// Matches the orb's .08s CSS transitions, which interpolate between samples.
const SAMPLE_MS = 80;

export class AudioMeter {
  #ctx = null;
  #local = null;
  #remote = null;
  #timer = null;
  #onLevel;
  #user = 0;
  #hold = 0;
  #assistant = 0;
  #buffer = new Uint8Array(1024);

  constructor({ onLevel = () => {} } = {}) {
    this.#onLevel = onLevel;
  }

  attach({ local, remote } = {}) {
    const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (typeof AudioCtx !== 'function') return;
    if (local !== undefined) this.#connect('local', local, AudioCtx);
    if (remote !== undefined) this.#connect('remote', remote, AudioCtx);
    if ((this.#local || this.#remote) && this.#timer === null) this.#timer = setInterval(this.#sample, SAMPLE_MS);
  }

  #connect(slot, stream, AudioCtx) {
    const prev = slot === 'local' ? this.#local : this.#remote;
    if (prev?.stream === stream) return;
    try { prev?.source.disconnect(); } catch { /* ignore */ }
    if (slot === 'local') this.#local = null;
    else this.#remote = null;
    if (!stream || !stream.getAudioTracks?.().length) return;
    try {
      this.#ctx ??= new AudioCtx();
      if (this.#ctx.state === 'suspended') void this.#ctx.resume().catch(() => {});
      const source = this.#ctx.createMediaStreamSource(stream);
      const analyser = this.#ctx.createAnalyser();
      analyser.fftSize = this.#buffer.length;
      analyser.smoothingTimeConstant = 0.6;
      source.connect(analyser);
      const entry = { stream, source, analyser };
      if (slot === 'local') this.#local = entry;
      else this.#remote = entry;
    } catch {
      // Audio visualization is progressive enhancement only.
    }
  }

  #sample = () => {
    const rawUser = this.#local?.stream.getAudioTracks().some(t => t.enabled && t.readyState === 'live')
      ? rms(this.#local.analyser, this.#buffer) : 0;
    const rawAi = this.#remote ? rms(this.#remote.analyser, this.#buffer) : 0;
    this.#user = this.#user * 0.13 + rawUser * 0.87;
    this.#assistant = this.#assistant * 0.13 + rawAi * 0.87;
    let speaker = this.#assistant > 0.08 && this.#assistant >= this.#user * 0.9 ? 'assistant'
      : this.#user > 0.07 ? 'user' : 'idle';
    // Bridge the short gaps between words so the status does not flicker.
    if (speaker === 'assistant') this.#hold = 9;
    else if (speaker === 'idle' && this.#hold-- > 0) speaker = 'assistant';
    this.#onLevel({ user: this.#user, assistant: this.#assistant, speaker });
  };

  stop() {
    clearInterval(this.#timer);
    this.#timer = null;
    try { this.#local?.source.disconnect(); } catch { /* ignore */ }
    try { this.#remote?.source.disconnect(); } catch { /* ignore */ }
    this.#local = this.#remote = null;
    if (this.#ctx) {
      const ctx = this.#ctx;
      this.#ctx = null;
      void ctx.close?.().catch(() => {});
    }
    this.#user = this.#assistant = 0;
    this.#onLevel({ user: 0, assistant: 0, speaker: 'idle' });
  }
}
