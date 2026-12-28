import { recentHistory, runDisplayTool, validateCard } from './conversation.js';

const noop = () => {};
const IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const FILTERED = 'The content filter ended this call. You can continue, but the assistant won’t remember what was said before.';
const VIDEO_SOURCES = { camera: 'camera', screen: 'screen', sketch: 'sketchpad' };

function releaseVideo(share) {
  if (!share) return;
  if (share.ended) share.track.removeEventListener('ended', share.ended);
  if (share.ownsTrack) share.stream?.getVideoTracks().forEach(track => track.stop());
  try { share.onStop?.(); } catch (error) { console.error('Video cleanup failed', error); }
}

async function clearVideoSender(c) {
  try { await c.video.sender.replaceTrack(null); } catch { /* Peer may already be closed. */ }
}

export class LiveSession {
  constructor({
    audio, onState = noop, onTranscript = noop, onCard = noop, onError = noop,
    onActivity = noop, onPlayback = noop, onMute = noop, onVideo = noop,
    onStreams = noop, onClosed = noop, onIdle = noop, onFiltered = noop,
  }) {
    Object.assign(this, {
      audio, onState, onTranscript, onCard, onError,
      onActivity, onPlayback, onMute, onVideo, onStreams, onClosed, onIdle, onFiltered,
    });
    this.connection = null;
    this.state = 'idle';
    this.muted = false;
    this.serial = 0;
  }

  setState(state) {
    this.state = state;
    this.onState(state);
  }

  isCurrent(c) { return this.connection === c; }
  isOpen(c) { return this.isCurrent(c) && !c.closing; }

  listen(c, target, name, callback) {
    const guarded = event => { if (this.isCurrent(c)) callback(event); };
    target.addEventListener(name, guarded);
    c.listeners.push(() => target.removeEventListener(name, guarded));
  }

  later(c, callback, ms) {
    const timer = setTimeout(() => {
      c.timers.delete(timer);
      if (this.isCurrent(c)) callback();
    }, ms);
    c.timers.add(timer);
    return timer;
  }

  cancelTimer(c, timer) {
    clearTimeout(timer);
    c.timers.delete(timer);
  }

  refreshIdleTimer(c) {
    if (c.idleTimer) this.cancelTimer(c, c.idleTimer);
    c.idleTimer = null;
    if (!this.isOpen(c) || !c.ready || c.working.size) return;
    c.idleTimer = this.later(c, () => {
      c.idleTimer = null;
      void this.stop().then(() => this.onIdle());
    }, IDLE_TIMEOUT_MS);
  }

  noteActivity() {
    const c = this.connection;
    if (c && this.isOpen(c) && c.ready) this.refreshIdleTimer(c);
  }

  #emitActivity(c) {
    if (!c.working.size) {
      this.onActivity({ working: false, label: '' });
      return;
    }
    const labels = [...c.working.values()];
    const label = labels.find(value => value.startsWith('Searching'))
      || labels.find(value => value.includes('card'))
      || labels.at(-1)
      || 'Thinking…';
    this.onActivity({ working: true, label });
  }

  async start(config, history = [], { opening = false } = {}) {
    if (this.connection) return false;
    const c = {
      config: structuredClone(config), controller: new AbortController(), timers: new Set(), listeners: [],
      sessionStarted: false, ready: false, closing: false, responses: new Map(), latestResponses: new Map(),
      calls: new Set(), working: new Map(), id: ++this.serial, opening,
    };
    c.started = new Promise(resolve => { c.resolveStarted = resolve; });
    this.connection = c;
    this.audio.muted = false;
    this.onPlayback(false);
    this.setState('permission');
    c.startupTimer = this.later(c, () => this.fail(c, 'Connection timed out. Check microphone permission and try again.'), 60000);
    try {
      if (!navigator.mediaDevices?.getUserMedia || typeof RTCPeerConnection === 'undefined') {
        throw new Error('Live chat needs a browser with microphone and WebRTC support, on HTTPS or localhost.');
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (!this.isOpen(c)) {
        stream.getTracks().forEach(track => track.stop());
        return false;
      }
      c.stream = stream;
      const tracks = stream.getAudioTracks();
      if (!tracks.some(track => track.readyState === 'live')) throw new Error('No working microphone was found. Connect one and try again.');
      tracks.forEach(track => {
        track.enabled = !this.muted;
        this.listen(c, track, 'ended', () => {
          if (!c.closing) this.fail(c, 'The microphone stopped. Reconnect to use it again.');
        });
        this.listen(c, track, 'mute', () => {
          if (c.ready && !c.closing && !this.muted) {
            c.micPaused = true;
            this.onError('The browser paused microphone input. Keep this page open or reconnect.');
          }
        });
        this.listen(c, track, 'unmute', () => {
          if (c.micPaused) this.onError('');
          c.micPaused = false;
          this.activate(c);
        });
      });
      this.setState('connecting');
      c.peer = new RTCPeerConnection();
      c.remote = new MediaStream();
      this.listen(c, c.peer, 'track', event => {
        if (event.track.kind === 'video') return;
        c.remote.addTrack(event.track);
        this.listen(c, event.track, 'ended', () => {
          if (!c.closing) this.fail(c, 'Assistant audio stopped. Reconnect to continue.');
        });
        if (c.closing) return;
        this.audio.srcObject = c.remote;
        this.onStreams({ local: c.stream, remote: c.remote });
        void this.resumePlayback(c);
      });
      this.listen(c, c.peer, 'connectionstatechange', () => this.checkHealth());
      tracks.forEach(track => c.peer.addTrack(track, stream));
      if (typeof c.peer.addTransceiver === 'function') {
        try { c.video = c.peer.addTransceiver('video', { direction: 'sendonly' }); }
        catch { /* Voice-only fallback if browser cannot reserve a video sender. */ }
      }
      c.channel = c.peer.createDataChannel('oai-events');
      this.listen(c, c.channel, 'message', event => {
        try { this.receive(c, JSON.parse(event.data)); }
        catch (error) { this.fail(c, `Could not process a session event: ${error.message}`); }
      });
      this.listen(c, c.channel, 'error', () => {
        if (!c.closing) this.fail(c, 'The event connection failed. Reconnect to continue.');
      });
      this.listen(c, c.channel, 'close', () => {
        if (c.closing) this.finish(c);
        else this.fail(c, 'The connection closed. Reconnect to continue.');
      });
      const offer = await c.peer.createOffer();
      if (!this.isOpen(c)) return false;
      await c.peer.setLocalDescription(offer);
      if (!this.isOpen(c)) return false;
      await this.gatherIce(c);
      if (!this.isOpen(c)) return false;
      const sdp = c.peer.localDescription?.sdp;
      if (!sdp) throw new Error('The browser could not create a connection offer.');
      const timeout = this.later(c, () => this.fail(c, 'The server took too long to connect. Please try again.'), 25000);
      const restored = recentHistory(history);
      c.restored = restored.length;
      const response = await fetch('/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...c.config, sdp, history: restored,
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        }),
        signal: c.controller.signal,
      });
      if (!this.isOpen(c)) return false;
      let result;
      try { result = await response.json(); } catch {
        throw new Error(`The server returned an unreadable response (${response.status}).`);
      }
      this.cancelTimer(c, timeout);
      if (!this.isOpen(c)) return false;
      if (!response.ok) throw new Error(typeof result.error === 'string' ? result.error : `Connection failed (${response.status}).`);
      if (!result.session?.id || result.transport?.type !== 'webrtc' || typeof result.transport.sdp !== 'string' || !result.transport.sdp) {
        throw new Error('The server returned an invalid session answer.');
      }
      c.sessionId = result.session.id;
      c.connectedAt = performance.now();
      c.readyTimer = this.later(c, () => this.fail(c, c.sessionStarted
        ? 'The microphone did not become ready. Reconnect to try again.'
        : 'The live session did not become ready. Reconnect to try again.'), 20000);
      await c.peer.setRemoteDescription({ type: 'answer', sdp: result.transport.sdp });
      if (!this.isOpen(c)) return false;
      return await c.started;
    } catch (error) {
      if (this.isOpen(c)) {
        const message = error.name === 'NotAllowedError'
          ? 'Microphone access is blocked. Allow it for this site from the address bar menu or browser settings, then try again.'
          : ['NotFoundError', 'OverconstrainedError'].includes(error.name) ? 'No microphone was found. Connect one and try again.'
            : error.message || 'Could not connect.';
        this.fail(c, message);
      }
      return false;
    }
  }

  gatherIce(c) {
    if (c.peer.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve, reject) => {
      let quiet;
      const finish = error => {
        this.cancelTimer(c, timer);
        this.cancelTimer(c, quiet);
        c.peer.removeEventListener('icecandidate', settle);
        c.peer.removeEventListener('icegatheringstatechange', changed);
        c.controller.signal.removeEventListener('abort', aborted);
        error ? reject(error) : resolve();
      };
      const changed = () => { if (c.peer.iceGatheringState === 'complete') finish(); };
      // Usable UDP candidates arrive together within milliseconds; 'complete' also waits ~120 ms for TCP ones.
      const settle = () => {
        this.cancelTimer(c, quiet);
        quiet = this.later(c, () => finish(), 20);
      };
      const aborted = () => finish(new Error('Connection cancelled.'));
      const timer = this.later(c, () => finish(new Error('Network setup timed out. Try another connection.')), 10000);
      c.peer.addEventListener('icecandidate', settle);
      c.peer.addEventListener('icegatheringstatechange', changed);
      c.controller.signal.addEventListener('abort', aborted, { once: true });
      changed();
    });
  }

  send(c, event) {
    if (!this.isOpen(c) || !c.sessionStarted || c.channel?.readyState !== 'open') {
      throw new Error('The live connection is not ready.');
    }
    c.channel.send(JSON.stringify({ event_id: `client_${c.id}_${++this.serial}`, ...event }));
  }

  activate(c) {
    if (!this.isOpen(c) || !c.sessionStarted || c.disconnectTimer || c.ready) return;
    const tracks = c.stream.getAudioTracks();
    if (tracks.some(track => track.readyState !== 'live')) {
      this.fail(c, 'The microphone stopped. Reconnect to use it again.');
      return;
    }
    if (!this.muted && tracks.some(track => track.muted)) return;
    try {
      c.ready = true;
      this.cancelTimer(c, c.startupTimer);
      this.cancelTimer(c, c.readyTimer);
      this.setState('active');
      this.onStreams({ local: c.stream, remote: c.remote });
      this.onVideo(this.videoState);
      if (this.muted) this.setMuted(true);
      if (c.opening && c.config.preset !== 'general') {
        this.later(c, () => this.#sendPresetOpening(c), 350);
      }
      this.refreshIdleTimer(c);
      c.resolveStarted(true);
    } catch (error) {
      this.fail(c, `Could not start the live session: ${error.message}`);
    }
  }

  #sendPresetOpening(c) {
    if (!this.isOpen(c) || !c.ready || c.channel?.readyState !== 'open') return;
    const settings = c.config.settings || {};
    const preset = c.config.preset;
    try {
      if (preset === 'tutor') {
        const language = settings.language?.trim();
        const support = settings.supportLanguage?.trim();
        const askIn = support && (!settings.level || settings.level.toLowerCase() === 'beginner')
          ? support : language || support;
        const prompt = language
          ? `The learner selected ${JSON.stringify(language)}. Begin directly with one concise prompt or question to start practice — no filler greeting.`
          : 'Ask one short question: which language would they like to practice?';
        this.send(c, {
          type: 'session.instructions.append', delegation_id: null,
          content: `Opening turn only: ${prompt}${askIn ? ` Ask in ${JSON.stringify(askIn)}.` : ''} Then listen.`,
        });
      } else if (preset === 'interview') {
        const role = settings.role?.trim();
        if (role) {
          this.send(c, {
            type: 'session.instructions.append', delegation_id: null,
            content: `Opening turn only: The candidate chose ${JSON.stringify(role)}. Wait for the backend's first interview question card, then ask it once without filler.`,
          });
          this.send(c, {
            type: 'response.item.create',
            item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Start the interview with one strong opening question for the configured role and display it with show_card.' }] },
          });
          this.send(c, { type: 'response.create' });
        } else {
          this.send(c, {
            type: 'session.instructions.append', delegation_id: null,
            content: 'Opening turn only: Ask one short question — which role would they like to practice interviewing for? Then listen.',
          });
        }
      }
    } catch { /* Non-fatal if session closed mid-opening. */ }
  }

  receive(c, event) {
    if (!event || typeof event.type !== 'string') throw new Error('Invalid event format.');
    if (event.type === 'session.closed') {
      const reason = typeof event.reason === 'string' ? event.reason : null;
      if (c.closing || reason === 'close_requested') {
        this.finish(c, event.usage ?? null, true, reason);
        return;
      }
      c.endReason = reason;
      if (reason === 'content') c.filtered = true;
      const messages = {
        expired: 'This session reached its time limit. Continue when ready.',
        remote_hangup: 'The session ended on the service. Continue when ready.',
        connection_lost: 'The connection was lost. Reconnect to continue.',
      };
      this.onError(c.filtered ? FILTERED : messages[reason] || 'The session ended unexpectedly. Continue when ready.');
      this.onClosed({ usage: event.usage ?? null, sessionId: c.sessionId, confirmed: true, reason });
      this.cleanup(c, !c.filtered && (reason === 'connection_lost' || !reason) ? 'error' : 'ended');
      return;
    }
    if (c.closing) return;
    if (event.type === 'session.started') {
      if (!c.sessionStarted) {
        c.sessionStarted = true;
        this.activate(c);
      }
    } else if (event.type === 'session.input_transcript.delta' || event.type === 'session.output_transcript.delta') {
      if (c.sessionStarted) {
        this.refreshIdleTimer(c);
        this.onTranscript(event);
      }
    } else if (event.type === 'session.delegation.created') {
      const id = event.delegation?.id || event.delegation_id || 'delegation';
      c.working.set(id, 'Thinking…');
      this.#emitActivity(c);
      this.refreshIdleTimer(c);
    } else if (event.type === 'response.event') {
      this.responseEvent(c, event);
      this.refreshIdleTimer(c);
    } else if (event.type === 'session.error') {
      c.errorCode = event.error?.code;
      if (c.errorCode === 'content_filter') c.filtered = true;
      this.fail(c, event.error?.message || event.message || 'The live session failed.');
    } else if (event.type === 'error') {
      const message = event.error?.message || event.message || 'The service rejected a command.';
      c.errorCode = event.error?.code;
      if (c.errorCode === 'content_filter') {
        // The service normally closes right after this, but the connection can drop before it says so.
        c.filtered = true;
        this.later(c, () => { c.filtered = false; }, 5000);
      }
      c.working.clear();
      this.#emitActivity(c);
      if (!c.sessionStarted) this.fail(c, message);
      else {
        if (c.pendingMute && event.error?.client_event_id === c.pendingMute.id) {
          this.cancelTimer(c, c.pendingMute.timer);
          if (!c.pendingMute.muted) {
            this.muted = true;
            c.stream.getAudioTracks().forEach(track => { track.enabled = false; });
            this.onMute(true);
          }
          c.pendingMute = null;
        }
        this.onError(message);
        this.refreshIdleTimer(c);
      }
    } else if (event.type === 'session.input_audio.muted' || event.type === 'session.input_audio.unmuted') {
      if (event.client_event_id === c.pendingMute?.id) {
        this.cancelTimer(c, c.pendingMute.timer);
        c.pendingMute = null;
      }
    }
  }

  responseEvent(c, envelope) {
    const event = envelope.event;
    if (!event || typeof event.type !== 'string') throw new Error('Invalid delegated response event.');
    const delegation = envelope.delegation_id || 'delegation';
    const id = event.response?.id || event.response_id || c.latestResponses.get(delegation) || delegation;
    if (event.type === 'response.created') c.latestResponses.set(delegation, id);
    let response = c.responses.get(id);
    if (!response) {
      response = { calls: new Set(), returned: new Set(), completed: false, continued: false, failed: false };
      c.responses.set(id, response);
    }

    if (event.type === 'response.created' || event.type === 'response.in_progress') {
      if (!c.working.has(delegation)) c.working.set(delegation, 'Thinking…');
      this.#emitActivity(c);
    } else if (
      event.type === 'response.mcp_call.in_progress' ||
      event.type === 'response.mcp_list_tools.in_progress' ||
      (event.type === 'response.output_item.added' && event.item?.type === 'mcp_call')
    ) {
      c.working.set(delegation, 'Searching…');
      this.#emitActivity(c);
    } else if (event.type === 'response.output_item.added' && event.item?.type === 'function_call') {
      c.working.set(delegation, 'Updating card…');
      this.#emitActivity(c);
    }

    if (event.type === 'response.output_item.done' && event.item?.type === 'function_call') {
      const item = event.item;
      if (typeof item.call_id !== 'string' || !item.call_id) throw new Error('A tool call is missing its call ID.');
      if (c.calls.has(item.call_id)) return;
      c.calls.add(item.call_id);
      response.calls.add(item.call_id);
      const result = runDisplayTool(item, this.onCard);
      this.send(c, {
        type: 'response.item.create',
        item: { type: 'function_call_output', call_id: item.call_id, output: JSON.stringify(result) },
      });
      response.returned.add(item.call_id);
      if (!result.shown) this.onError(result.error);
    }
    if (event.type === 'response.completed') {
      if (response.completed) return;
      response.completed = true;
    }
    if (['response.failed', 'response.incomplete', 'response.cancelled', 'error'].includes(event.type)) {
      response.failed = true;
      c.working.delete(delegation);
      this.onError(event.response?.error?.message || event.error?.message || event.message || 'A background task did not finish. You can ask again.');
    }
    if (response.completed || response.failed) {
      c.working.delete(delegation);
      if (!response.failed && response.calls.size && response.calls.size === response.returned.size && !response.continued) {
        response.continued = true;
        this.send(c, { type: 'response.create' });
        c.working.set(delegation, 'Thinking…');
      }
      this.#emitActivity(c);
    }
    if (c.responses.size > 200) {
      for (const [key, entry] of c.responses) {
        if (key !== id && (entry.completed || entry.failed)) c.responses.delete(key);
        if (c.responses.size <= 160) break;
      }
    }
  }

  sendNote(rawText) {
    const c = this.connection;
    const text = typeof rawText === 'string' ? rawText.trim().slice(0, 1200) : '';
    if (!text || !c || !this.isOpen(c) || !c.ready || c.channel?.readyState !== 'open') return false;
    try {
      this.send(c, {
        type: 'session.thinking.append',
        delegation_id: null,
        content: `The user sent a text note in the app: ${text}`,
      });
      this.send(c, {
        type: 'response.item.create',
        item: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
      });
      this.send(c, { type: 'response.create' });
      this.refreshIdleTimer(c);
      return true;
    } catch (error) {
      this.onError(`Could not send note: ${error.message}`);
      return false;
    }
  }

  repeatPhrase(value) {
    const c = this.connection;
    if (!c || !this.isOpen(c) || !c.ready) {
      this.onError('Start or continue a conversation to hear this phrase.');
      return false;
    }
    const { card, error } = validateCard(value);
    if (error || card.kind !== 'phrase') {
      this.onError(error || 'Only phrase cards can be replayed.');
      return false;
    }
    try {
      void this.resumePlayback(c);
      this.send(c, {
        type: 'session.commentary.append',
        delegation_id: null,
        content: `Replay request. Say this practice phrase exactly once and say nothing else: ${JSON.stringify(card.title)}`,
      });
      return true;
    } catch (error) {
      this.onError(`Could not repeat the phrase: ${error.message}`);
      return false;
    }
  }

  get videoState() {
    const c = this.connection?.closing ? null : this.connection;
    const video = c?.ready && c.video;
    return {
      active: Boolean(c?.share),
      source: c?.share?.source ?? null,
      available: typeof video?.sender?.replaceTrack === 'function' && ['sendonly', 'sendrecv'].includes(video.currentDirection),
      pending: c?.videoRequest?.source ?? null,
      facingMode: c?.facingMode || 'environment',
      stream: c?.share?.stream ?? null,
      busy: Boolean(c?.videoRequest || c?.videoStopping),
    };
  }

  async startCamera({ facingMode } = {}) {
    const target = facingMode === 'user' || facingMode === 'environment' ? facingMode : this.videoState.facingMode;
    return this.#startVideo({ source: 'camera', ownsTrack: true, facingMode: target }, async (c, request) => {
      if (c.share?.source === 'camera' && c.share.ownsTrack) c.share.track.stop();
      try {
        return await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: target }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false,
        });
      } catch (error) {
        if (error.name !== 'OverconstrainedError' || c.videoRequest !== request) throw error;
        return navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      }
    });
  }

  async flipCamera() {
    const { source, facingMode } = this.videoState;
    if (source !== 'camera') return false;
    return this.startCamera({ facingMode: facingMode === 'environment' ? 'user' : 'environment' });
  }

  async startScreen() {
    if (typeof navigator.mediaDevices?.getDisplayMedia !== 'function') {
      this.onError('Screen sharing is not supported in this browser.');
      return false;
    }
    return this.#startVideo({ source: 'screen', ownsTrack: true }, () =>
      navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 5, max: 10 } }, audio: false }));
  }

  async startVideoStream(stream, { source = 'sketch', ownsTrack = false, onStop } = {}) {
    if (!Object.hasOwn(VIDEO_SOURCES, source)) return false;
    return this.#startVideo({ source, stream, ownsTrack, onStop });
  }

  async #startVideo(request, capture) {
    const c = this.connection;
    const { available, busy } = this.videoState;
    if (!available || busy || this.state !== 'active' || c.channel.readyState !== 'open') return false;
    c.videoRequest = request;
    this.onVideo(this.videoState);
    if (c.videoRequest !== request) return false;
    try {
      const previousDeviceId = request.source === 'camera' && c.share?.source === 'camera'
        ? c.share.track.getSettings?.().deviceId : null;
      if (capture) {
        request.stream = await capture(c, request);
        if (c.videoRequest !== request) {
          releaseVideo(request);
          return false;
        }
      }
      request.track = request.stream?.getVideoTracks().find(track => track.readyState === 'live');
      if (!request.track) throw new Error('No live video track was found.');
      if (request.source === 'camera') {
        const { facingMode, deviceId } = request.track.getSettings?.() ?? {};
        if (facingMode === 'environment' || facingMode === 'user') request.facingMode = facingMode;
        else if (!facingMode && deviceId && deviceId === previousDeviceId) request.facingMode = c.facingMode;
      }
      await c.video.sender.replaceTrack(request.track);
    } catch (error) {
      if (c.videoRequest !== request) return false;
      if (request.previousEnded || c.share?.track.readyState === 'ended') await this.stopVideo();
      else {
        c.videoRequest = null;
        releaseVideo(request);
        this.onVideo(this.videoState);
      }
      if (this.isOpen(c) && error.name !== 'AbortError') {
        const messages = request.source === 'camera' ? {
          NotAllowedError: "Camera access wasn't allowed. You can keep talking.",
          NotFoundError: 'No camera was found. You can keep talking.',
          OverconstrainedError: 'No camera was found. You can keep talking.', // WebKit
          NotReadableError: 'Could not open the camera. Check whether another app is using it.',
        } : { NotAllowedError: "Screen sharing wasn't allowed. You can keep talking." };
        this.onError(messages[error.name] || 'Could not share video. You can keep talking.');
      }
      return false;
    }
    if (c.videoRequest !== request) return false;
    const previous = c.share;
    c.share = request;
    c.videoRequest = null;
    releaseVideo(previous);
    if (c.share !== request) return false;
    if (request.track.readyState !== 'live') {
      await this.stopVideo({ silent: !previous && !request.previousEnded });
      return false;
    }
    if (request.facingMode) c.facingMode = request.facingMode;
    request.ended = () => {
      if (c.share !== request) return;
      const pending = c.videoRequest;
      if (!pending) return void this.stopVideo();
      pending.previousEnded = true;
      c.share = null;
      releaseVideo(request);
      if (!pending.track) void clearVideoSender(c);
      this.onVideo(this.videoState);
    };
    request.track.addEventListener('ended', request.ended);
    this.#syncVideo(c, request.source);
    this.refreshIdleTimer(c);
    this.onVideo(this.videoState);
    return true;
  }

  #syncVideo(c, source) {
    if (!this.isOpen(c) || c.channel.readyState !== 'open') return;
    try {
      if (source) {
        this.send(c, {
          type: 'session.thinking.append', delegation_id: null,
          content: `The user is sharing their ${VIDEO_SOURCES[source]}.`,
        });
      }
      this.send(c, {
        type: 'session.instructions.append', delegation_id: null,
        content: source
          ? "Sharing is active. Use new live frames to describe or help with what is shown. If small text or a detail is unclear, ask for a closer look. Don't announce this change."
          : "Visual sharing stopped. Treat earlier images as history. If asked what is visible now, say you have no live view. Don't announce this change.",
      });
    } catch { this.onError('Could not update the assistant about visual sharing.'); }
  }

  #detachVideo(c) {
    const { share, videoRequest } = c;
    c.share = c.videoRequest = null;
    releaseVideo(share);
    releaseVideo(videoRequest);
    if (share || videoRequest?.track) return clearVideoSender(c);
  }

  // Drops a request still waiting on a picker or prompt, leaving any current share alone.
  cancelVideoRequest() {
    const c = this.connection;
    const request = c?.videoRequest;
    if (!request) return;
    if (!c.share) return void this.stopVideo();
    c.videoRequest = null;
    releaseVideo(request);
    if (request.track) void c.video.sender.replaceTrack(c.share.track).catch(noop);
    this.onVideo(this.videoState);
  }

  async stopVideo({ silent = false } = {}) {
    const c = this.connection;
    if (!c?.share && !c?.videoRequest) return;
    const active = Boolean(c.share || c.videoRequest?.previousEnded);
    c.videoStopping = true;
    const detached = this.#detachVideo(c);
    this.onVideo(this.videoState);
    await detached;
    if (!this.isOpen(c)) return;
    c.videoStopping = false;
    if (active && !silent) this.#syncVideo(c);
    this.refreshIdleTimer(c);
    this.onVideo(this.videoState);
  }

  setMuted(muted) {
    this.muted = muted;
    const c = this.connection;
    c?.stream?.getAudioTracks().forEach(track => { track.enabled = !muted && c.ready && !c.closing; });
    this.onMute(muted);
    if (!c?.ready || c.closing) return;
    try {
      if (c.pendingMute) this.cancelTimer(c, c.pendingMute.timer);
      const id = `mic_${c.id}_${++this.serial}`;
      const timer = this.later(c, () => {
        c.pendingMute = null;
        this.onError('The microphone changed locally, but the service has not confirmed it.');
      }, 8000);
      c.pendingMute = { id, muted, timer };
      this.send(c, { type: muted ? 'session.input_audio.mute' : 'session.input_audio.unmute', event_id: id });
    } catch (error) { this.fail(c, error.message); }
  }

  async resumePlayback(c = this.connection) {
    if (!c || !this.isOpen(c) || !this.audio.srcObject) return;
    try {
      await this.audio.play();
      if (this.isOpen(c)) this.onPlayback(false);
    } catch (error) {
      if (this.isOpen(c)) {
        this.onPlayback(true);
        if (error.name !== 'NotAllowedError' && error.name !== 'AbortError') {
          this.onError(`Audio playback failed: ${error.message}`);
        }
      }
    }
  }

  checkHealth(online = navigator.onLine !== false) {
    const c = this.connection;
    if (!c || c.closing || !c.peer) return;
    if (c.stream?.getAudioTracks().some(track => track.readyState === 'ended')) {
      this.fail(c, 'The microphone stopped while this page was away. Reconnect to continue.');
      return;
    }
    if (c.ready && !this.muted && c.stream?.getAudioTracks().some(track => track.muted)) {
      // Phones unmute the microphone a moment after the page returns, so give it time.
      c.mutedTimer ??= this.later(c, () => {
        c.mutedTimer = null;
        if (!this.muted && c.stream.getAudioTracks().some(track => track.muted)) {
          this.fail(c, 'The browser is not providing microphone audio. Reconnect to restore the microphone.');
        }
      }, 3000);
    }
    const state = c.peer.connectionState;
    if (state === 'failed' || state === 'closed') {
      this.fail(c, 'The live connection was lost. Reconnect to continue.');
    } else if (!online || state === 'disconnected') {
      if (c.disconnectTimer) return;
      this.setState('disconnected');
      c.disconnectTimer = this.later(c, () => this.fail(c, 'The connection was interrupted. Reconnect when ready.'), 5000);
    } else if (state === 'connected') {
      this.cancelTimer(c, c.disconnectTimer);
      c.disconnectTimer = null;
      if (c.ready && c.channel.readyState === 'open') this.setState('active');
      else if (!c.ready) {
        this.setState('connecting');
        this.activate(c);
      }
    }
  }

  stop({ immediate = false } = {}) {
    const c = this.connection;
    if (!c) return Promise.resolve();
    if (c.closing) {
      if (immediate) this.finish(c);
      return c.closed;
    }
    c.closing = true;
    c.closed = new Promise(resolve => { c.resolveClosed = resolve; });
    c.timers.forEach(timer => clearTimeout(timer));
    c.timers.clear();
    c.pendingMute = null;
    void this.#detachVideo(c);
    this.onVideo(this.videoState);
    c.stream?.getTracks().forEach(track => { track.enabled = false; track.stop(); });
    this.audio.pause();
    this.onActivity({ working: false, label: '' });
    this.setState('closing');
    if (c.sessionStarted && c.channel?.readyState === 'open') {
      try { c.channel.send(JSON.stringify({ type: 'session.close' })); } catch {
        this.finish(c);
        return c.closed;
      }
      if (!immediate) {
        this.later(c, () => this.finish(c), 5000);
        return c.closed;
      }
    }
    if (c.sessionStarted) this.finish(c);
    else this.cleanup(c, 'ended');
    return c.closed;
  }

  finish(c, usage = null, confirmed = false, reason = null) {
    if (!this.isCurrent(c)) return;
    this.onClosed({ usage, sessionId: c.sessionId, confirmed, reason });
    this.cleanup(c, 'ended');
  }

  fail(c, message) {
    if (!this.isCurrent(c)) return;
    c.endReason = message;
    this.onError(c.filtered ? FILTERED : message);
    if (c.sessionStarted && !c.closing && c.channel?.readyState === 'open') {
      try { c.channel.send(JSON.stringify({ type: 'session.close' })); }
      catch (error) { this.onError(`${message} Session close could not be confirmed: ${error.message}`); }
    }
    this.cleanup(c, c.closing || c.filtered ? 'ended' : 'error');
  }

  // Lets the server log say why a call ended. Never include what was said.
  #reportEnd(c) {
    if (!c.sessionId) return;
    navigator.sendBeacon?.('/ended', new Blob([JSON.stringify({
      session: c.sessionId, reason: c.endReason || 'user_or_idle', code: c.errorCode, filtered: Boolean(c.filtered),
      connection: c.peer?.connectionState, seconds: Math.round((performance.now() - c.connectedAt) / 1000), restored: c.restored,
    })], { type: 'application/json' }));
  }

  cleanup(c, state) {
    if (!this.isCurrent(c)) return;
    this.connection = null;
    this.#reportEnd(c);
    if (c.filtered) this.onFiltered();
    if (!c.closing) {
      void this.#detachVideo(c);
      this.onVideo(this.videoState);
    }
    c.listeners.forEach(remove => remove());
    c.controller.abort();
    c.timers.forEach(timer => clearTimeout(timer));
    c.timers.clear();
    const tracks = new Set([
      ...(c.stream?.getTracks() || []), ...(c.remote?.getTracks() || []),
      ...(c.peer?.getReceivers().map(receiver => receiver.track).filter(Boolean) || []),
    ]);
    tracks.forEach(track => { track.enabled = false; track.stop(); });
    c.channel?.close();
    c.peer?.close();
    this.audio.pause();
    this.audio.srcObject = null;
    this.audio.muted = false;
    c.responses.clear();
    c.latestResponses.clear();
    c.calls.clear();
    c.working.clear();
    this.onStreams({ local: null, remote: null });
    this.onActivity({ working: false, label: '' });
    this.onPlayback(false);
    c.resolveStarted(false);
    c.resolveClosed?.();
    this.setState(state);
  }
}
