import test from 'node:test';
import assert from 'node:assert/strict';
import { LiveSession } from '../public/live-session.js';

const flush = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

class Events extends EventTarget {
  emit(type, props = {}) { this.dispatchEvent(Object.assign(new Event(type), props)); }
}
class Track extends Events {
  constructor(kind = 'audio') { super(); this.kind = kind; }
  readyState = 'live';
  enabled = true;
  muted = false;
  stop() { this.readyState = 'ended'; this.enabled = false; }
}
class Stream {
  constructor(tracks = []) { this.tracks = tracks; }
  getTracks() { return this.tracks; }
  getAudioTracks() { return this.tracks.filter(t => t.kind === 'audio'); }
  getVideoTracks() { return this.tracks.filter(t => t.kind === 'video'); }
  addTrack(track) { this.tracks.push(track); }
}
class Channel extends Events {
  readyState = 'open';
  sent = [];
  send(data) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 'closed'; this.emit('close'); }
  server(event) { this.emit('message', { data: JSON.stringify(event) }); }
}
class VideoPeer extends Events {
  connectionState = 'new';
  iceGatheringState = 'complete';
  receivers = [];
  replacements = [];
  answerDirection = 'sendonly';
  channel = new Channel();
  createDataChannel(label) { this.label = label; return this.channel; }
  addTrack(track) { this.track = track; }
  addTransceiver(kind, { direction }) {
    this.video = { kind, direction, sender: { replaceTrack: async track => { this.replacements.push(track); } } };
    return this.video;
  }
  async createOffer() { this.offered = [this.video?.kind, this.video?.direction]; return { type: 'offer', sdp: 'offer' }; }
  async setLocalDescription(offer) { this.localDescription = { ...offer, sdp: 'offer-with-candidates' }; }
  async setRemoteDescription(answer) { this.answer = answer; if (this.video) this.video.currentDirection = this.answerDirection; }
  getReceivers() { return this.receivers; }
  close() { this.connectionState = 'closed'; }
  state(state) { this.connectionState = state; this.emit('connectionstatechange'); }
}

function fixture(t, { peerFactory } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const originals = new Map();
  const setGlobal = (name, value) => {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, value });
  };
  const peers = [], requests = [], mediaRequests = [];
  setGlobal('navigator', {
    onLine: true,
    mediaDevices: {
      getUserMedia: async constraints => {
        mediaRequests.push(constraints);
        return new Stream([new Track(constraints.video ? 'video' : 'audio')]);
      },
      getDisplayMedia: async () => new Stream([new Track('video')]),
    },
  });
  setGlobal('MediaStream', Stream);
  setGlobal('RTCPeerConnection', class {
    constructor() { const p = peerFactory ? peerFactory() : new VideoPeer(); peers.push(p); return p; }
  });
  setGlobal('fetch', async (url, options) => {
    requests.push({ url, body: JSON.parse(options.body) });
    return new Response(JSON.stringify({ session: { id: 'live_test' }, transport: { type: 'webrtc', sdp: 'answer' } }), { status: 201 });
  });

  const states = [], errors = [], cards = [], activities = [], streams = [], closed = [], idle = [];
  const audio = { srcObject: null, muted: false, play: async () => {}, pause: () => {} };
  const live = new LiveSession({
    audio,
    onState: s => states.push(s),
    onError: e => errors.push(e),
    onCard: c => cards.push(c),
    onActivity: a => activities.push(a),
    onStreams: s => streams.push(s),
    onClosed: info => closed.push(info),
    onIdle: () => idle.push(true),
  });

  t.after(async () => {
    await live.stop({ immediate: true });
    for (const [name, desc] of originals) {
      if (desc) Object.defineProperty(globalThis, name, desc);
      else delete globalThis[name];
    }
  });

  async function start(config = { preset: 'general' }, history = [], options = {}) {
    const starting = live.start(config, history, options);
    await flush();
    const peer = peers.at(-1);
    peer.channel.server({ type: 'session.started' });
    assert.equal(await starting, true);
    return peer;
  }

  return { live, peers, requests, mediaRequests, states, errors, cards, activities, streams, closed, idle, start };
}

test('session activates immediately on session.started without a 3s stall and pre-negotiates sendonly video', async t => {
  const { live, states, streams, start } = fixture(t);
  const peer = await start();
  assert.deepEqual(peer.offered, ['video', 'sendonly']);
  assert.equal(live.state, 'active');
  assert.equal(states.at(-1), 'active');
  assert.equal(live.videoState.available, true);
  assert.ok(streams.at(-1).local);
});

test('delegation reports web search and card updates, executes show_card, and continues the response', async t => {
  const { cards, activities, start } = fixture(t);
  const peer = await start();
  peer.channel.server({ type: 'session.delegation.created', delegation: { id: 'del_1' } });
  assert.deepEqual(activities.at(-1), { working: true, label: 'Thinking…' });

  peer.channel.server({
    type: 'response.event', delegation_id: 'del_1',
    event: { type: 'response.mcp_call.in_progress' },
  });
  assert.deepEqual(activities.at(-1), { working: true, label: 'Searching…' });

  const cardArgs = {
    kind: 'note', eyebrow: 'Web summary', title: 'Live facts',
    reading: '', body: 'Verified detail.', language: '',
    sources: [{ label: 'Example', url: 'https://example.com/' }],
  };
  peer.channel.server({
    type: 'response.event', delegation_id: 'del_1',
    event: {
      type: 'response.output_item.done',
      response_id: 'resp_1',
      item: { type: 'function_call', call_id: 'call_1', name: 'show_card', arguments: JSON.stringify(cardArgs) },
    },
  });
  peer.channel.server({
    type: 'response.event', delegation_id: 'del_1',
    event: { type: 'response.completed', response: { id: 'resp_1' } },
  });
  assert.deepEqual(cards, [cardArgs]);
  assert.ok(peer.channel.sent.some(e => e.type === 'response.item.create' && e.item.call_id === 'call_1'));
  assert.ok(peer.channel.sent.some(e => e.type === 'response.create'));
});

test('camera, screen, and sketch swap via replaceTrack and sync silent instructions without dropping audio', async t => {
  const { live, start } = fixture(t);
  const peer = await start();
  assert.equal(await live.startCamera(), true);
  assert.equal(live.videoState.source, 'camera');
  assert.equal(peer.replacements.length, 1);

  assert.equal(await live.startScreen(), true);
  assert.equal(live.videoState.source, 'screen');
  assert.equal(peer.replacements.length, 2);

  const canvasTrack = new Track('video');
  const stopped = [];
  assert.equal(await live.startVideoStream(new Stream([canvasTrack]), { source: 'sketch', onStop: () => stopped.push(true) }), true);
  assert.equal(live.videoState.source, 'sketch');

  await live.stopVideo();
  assert.equal(live.videoState.active, false);
  assert.equal(peer.replacements.at(-1), null);
  assert.equal(stopped.length, 1);
  assert.ok(peer.channel.sent.some(e => e.type === 'session.instructions.append' && /Visual sharing stopped/.test(e.content)));
  assert.equal(live.state, 'active');
});

test('mid-call sendNote and phrase repeatPhrase emit the expected Live protocol events', async t => {
  const { live, start } = fixture(t);
  const peer = await start();
  assert.equal(live.sendNote('https://openai.com'), true);
  assert.ok(peer.channel.sent.some(e => e.type === 'session.thinking.append' && e.content.includes('https://openai.com')));
  assert.ok(peer.channel.sent.some(e => e.type === 'response.item.create' && e.item.content[0].text === 'https://openai.com'));
  assert.ok(peer.channel.sent.some(e => e.type === 'response.create'));

  assert.equal(live.repeatPhrase({ kind: 'phrase', title: '你好', eyebrow: '', reading: '', body: '', language: 'Chinese', sources: [] }), true);
  assert.ok(peer.channel.sent.some(e => e.type === 'session.commentary.append' && e.content.includes('"你好"')));
  assert.equal(live.repeatPhrase({ kind: 'note', title: 'Not a phrase', eyebrow: '', reading: '', body: '', language: '', sources: [] }), false);
});

test('intentional mute stays alive during checkHealth and failed unmute rolls back safely', async t => {
  const { live, errors, start } = fixture(t);
  const peer = await start();
  live.setMuted(true);
  const audioTrack = live.connection.stream.getAudioTracks()[0];
  audioTrack.muted = true;
  live.checkHealth(true);
  assert.equal(live.state, 'active');

  live.setMuted(false);
  const unmute = peer.channel.sent.at(-1);
  peer.channel.server({ type: 'error', error: { client_event_id: unmute.event_id, message: 'Cannot unmute' } });
  assert.equal(live.muted, true);
  assert.equal(audioTrack.enabled, false);
  assert.ok(errors.at(-1).includes('Cannot unmute'));
});

test('inactivity timeout closes gracefully after 10 minutes and captures usage on session.closed', async t => {
  const { live, closed, idle, start } = fixture(t);
  const peer = await start();
  t.mock.timers.tick(10 * 60 * 1000);
  assert.ok(peer.channel.sent.some(e => e.type === 'session.close'));
  peer.channel.server({ type: 'session.closed', reason: 'close_requested', usage: { active_seconds: 600 } });
  await flush();
  assert.equal(idle.length, 1);
  assert.equal(closed.at(-1).confirmed, true);
  assert.deepEqual(closed.at(-1).usage, { active_seconds: 600 });
  assert.equal(live.state, 'ended');
});

test('ending outgoing screen share during a pending camera switch does not cancel the incoming camera', async t => {
  const { live, start } = fixture(t);
  const peer = await start();
  const screenTrack = new Track('video');
  const camTrack = new Track('video');
  const camPending = deferred();
  navigator.mediaDevices.getDisplayMedia = async () => new Stream([screenTrack]);
  navigator.mediaDevices.getUserMedia = async () => camPending.promise;

  assert.equal(await live.startScreen(), true);
  const switching = live.startCamera();
  await flush();
  screenTrack.stop();
  screenTrack.emit('ended');
  camPending.resolve(new Stream([camTrack]));
  assert.equal(await switching, true);
  assert.equal(live.videoState.source, 'camera');
  assert.equal(peer.replacements.at(-1), camTrack);
});
