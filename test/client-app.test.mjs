import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { storageKey } from '../public/conversation-store.js';

const flush = () => new Promise(resolve => setImmediate(resolve));

class Node extends EventTarget {
  constructor(tag, id = '') {
    super();
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.children = [];
    this.dataset = {};
    this.attributes = new Map();
    this.style = { setProperty() {} };
    this.hidden = false;
    this.disabled = false;
    this.open = false;
    this.value = '';
    this.options = [];
    this._text = '';
    this.scrollTop = 0;
    this.scrollHeight = 100;
    this.clientHeight = 100;
  }
  get textContent() { return this._text; }
  set textContent(v) { this._text = String(v); }
  get innerHTML() { return ''; }
  set innerHTML(_) { this.children = []; this.options = []; }
  setAttribute(k, v) { this.attributes.set(k, String(v)); }
  getAttribute(k) { return this.attributes.get(k) ?? null; }
  append(...items) {
    for (const item of items) {
      this.children.push(item);
      if (this.tagName === 'SELECT' && item?.tagName === 'OPTION') this.options.push(item);
      if (item?.tagName === 'OPTGROUP' && this.tagName === 'SELECT') this.options.push(...item.children);
    }
  }
  appendChild(item) { this.append(item); return item; }
  replaceChildren(...items) { this.children = []; this.append(...items); }
  remove() {}
  focus() {}
  click() { this.dispatchEvent(new Event('click', { bubbles: true })); }
  showModal() { this.open = true; }
  close() { this.open = false; this.dispatchEvent(new Event('close')); }
  play() { return Promise.resolve(); }
  pause() {}
  getContext() {
    return {
      lineCap: 'round', lineJoin: 'round',
      clearRect() {}, fillRect() {}, beginPath() {}, moveTo() {}, quadraticCurveTo() {},
      stroke() {}, arc() {}, fill() {}, drawImage() {},
    };
  }
  getBoundingClientRect() { return { left: 0, top: 0, width: 480, height: 300 }; }
  captureStream() {
    const track = Object.assign(new EventTarget(), { kind: 'video', readyState: 'live', stop() { this.readyState = 'ended'; } });
    return { getTracks: () => [track], getVideoTracks: () => [track] };
  }
}

function buildDom() {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const byId = new Map();
  const byAttr = (attr) => {
    const list = [];
    for (const node of all) if (node.dataset[attr] !== undefined) list.push(node);
    return list;
  };
  const all = [];
  for (const match of html.matchAll(/<([a-z0-9-]+)([^>]*)>/gi)) {
    const [, tag, attrs] = match;
    if (['!doctype', 'html', 'head', 'meta', 'title', 'link', 'script', 'body', 'svg', 'path', 'rect', 'circle', 'i', 'option', 'datalist', 'noscript'].includes(tag.toLowerCase())) continue;
    const id = attrs.match(/\bid="([^"]+)"/)?.[1] || '';
    const node = new Node(tag, id);
    if (/\bhidden\b/.test(attrs)) node.hidden = true;
    if (/\bdisabled\b/.test(attrs)) node.disabled = true;
    for (const d of attrs.matchAll(/data-([a-z-]+)="([^"]*)"/g)) {
      const camel = d[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      node.dataset[camel] = d[2];
    }
    all.push(node);
    if (id) byId.set(id, node);
  }
  const body = new Node('body');
  const documentElement = new Node('html');
  const doc = Object.assign(new EventTarget(), {
    body,
    documentElement,
    visibilityState: 'visible',
    getElementById: id => byId.get(id) ?? null,
    createElement: tag => new Node(tag),
    querySelectorAll: selector => {
      const m = selector.match(/^\[data-([a-z-]+)\]$/);
      if (!m) return [];
      const camel = m[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      return byAttr(camel);
    },
  });
  return { doc, byId };
}

class FakeTrack extends EventTarget {
  constructor(kind = 'audio') { super(); this.kind = kind; }
  readyState = 'live';
  enabled = true;
  muted = false;
  stop() { this.readyState = 'ended'; }
}
class FakeStream {
  constructor(tracks = []) { this.tracks = tracks; }
  getTracks() { return this.tracks; }
  getAudioTracks() { return this.tracks.filter(t => t.kind === 'audio'); }
  getVideoTracks() { return this.tracks.filter(t => t.kind === 'video'); }
  addTrack(t) { this.tracks.push(t); }
}

let importNonce = 0;

async function bootApp(t, saved = null) {
  const originals = new Map();
  const setGlobal = (name, value) => {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, value });
  };
  const { doc, byId } = buildDom();
  const win = new EventTarget();
  const storageMap = new Map();
  if (saved) storageMap.set(storageKey, JSON.stringify(saved));
  const storage = {
    getItem: k => storageMap.get(k) ?? null,
    setItem: (k, v) => storageMap.set(k, v),
    removeItem: k => storageMap.delete(k),
  };
  const locks = { request: async (_n, _o, fn) => fn() };
  let peer;
  class Peer extends EventTarget {
    connectionState = 'connected';
    iceGatheringState = 'complete';
    addTrack() {}
    addTransceiver() {
      this.video = { currentDirection: 'sendonly', sender: { replaceTrack: async () => {} } };
      return this.video;
    }
    createDataChannel() {
      this.channel = Object.assign(new EventTarget(), {
        readyState: 'open',
        sent: [],
        send(d) { this.sent.push(JSON.parse(d)); },
        close() { this.readyState = 'closed'; },
      });
      return this.channel;
    }
    async createOffer() { return { type: 'offer', sdp: 'v=0\nm=audio 9' }; }
    async setLocalDescription(o) { this.localDescription = o; }
    async setRemoteDescription() {}
    getReceivers() { return []; }
    close() {}
  }

  setGlobal('document', doc);
  setGlobal('window', win);
  setGlobal('localStorage', storage);
  setGlobal('Option', class {
    constructor(text, value) { this.tagName = 'OPTION'; this.text = text; this.value = value; }
  });
  setGlobal('navigator', {
    onLine: true,
    locks,
    mediaDevices: {
      getUserMedia: async c => new FakeStream([new FakeTrack(c.video ? 'video' : 'audio')]),
      getDisplayMedia: async () => new FakeStream([new FakeTrack('video')]),
    },
  });
  setGlobal('MediaStream', FakeStream);
  setGlobal('RTCPeerConnection', class { constructor() { peer = new Peer(); return peer; } });
  setGlobal('fetch', async () => new Response(JSON.stringify({
    session: { id: 'live_ui' }, transport: { type: 'webrtc', sdp: 'v=0\nm=audio 9' },
  }), { status: 201 }));

  t.after(() => {
    win.dispatchEvent(new Event('pagehide'));
    for (const [name, desc] of originals) {
      if (desc) Object.defineProperty(globalThis, name, desc);
      else delete globalThis[name];
    }
  });

  await import(`../public/app.js?run=${++importNonce}`);
  return { doc, byId, storageMap, getPeer: () => peer };
}

test('idle preset switching updates voice auto-label and settings sheet fields', async t => {
  const { byId } = await bootApp(t);
  assert.equal(byId.get('tutor-fields').hidden, true);
  assert.equal(byId.get('voice').options[0].text, 'Default (Marin)');

  // Click the Language tutor preset chip directly
  const chips = globalThis.document.querySelectorAll('[data-preset]');
  chips.find(b => b.dataset.preset === 'tutor').click();
  assert.equal(byId.get('tutor-fields').hidden, false);
  assert.equal(byId.get('voice').options[0].text, 'Auto (by language)');
  assert.equal(byId.get('preset-pill').hidden, false);
});

test('starting a call shows live dock, renders show_card with sources, toggles sketch/camera, and sends notes', async t => {
  const { doc, byId, getPeer } = await bootApp(t);
  byId.get('orb-button').click();
  await flush();
  const peer = getPeer();
  peer.channel.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify({ type: 'session.started' }) }));
  await flush();

  assert.equal(doc.body.dataset.phase, 'live');
  assert.equal(byId.get('live-dock').hidden, false);

  // Receive a WebIQ note card via show_card
  const card = {
    kind: 'note', eyebrow: 'Web summary', title: 'Live temperature',
    reading: '', body: '62°F and sunny.', language: '',
    sources: [{ label: 'Weather', url: 'https://weather.gov' }],
  };
  peer.channel.dispatchEvent(Object.assign(new Event('message'), {
    data: JSON.stringify({
      type: 'response.event', delegation_id: 'd1',
      event: { type: 'response.output_item.done', response_id: 'r1', item: { type: 'function_call', call_id: 'c1', name: 'show_card', arguments: JSON.stringify(card) } },
    }),
  }));
  assert.equal(byId.get('live-card').hidden, false);
  assert.equal(byId.get('card-title').textContent, 'Live temperature');
  assert.equal(byId.get('card-sources').hidden, false);

  // 1-tap toggle to Sketchpad
  byId.get('sketch-btn').click();
  await flush();
  assert.equal(doc.body.dataset.stage, 'sketch');
  assert.equal(byId.get('visual-stage').hidden, false);

  // 1-tap switch to Camera, then back to orb
  byId.get('camera-btn').click();
  await flush();
  assert.equal(doc.body.dataset.stage, 'camera');
  byId.get('camera-btn').click();
  await flush();
  assert.equal(doc.body.dataset.stage, 'orb');

  // Mid-call note submission
  byId.get('note-btn').click();
  assert.equal(byId.get('note-form').hidden, false);
  byId.get('note-input').value = 'Check https://example.com';
  byId.get('note-form').dispatchEvent(Object.assign(new Event('submit'), { preventDefault() {} }));
  assert.equal(byId.get('note-form').hidden, true);
  assert.ok(peer.channel.sent.some(e => e.type === 'response.item.create' && e.item?.content?.[0]?.text === 'Check https://example.com'));
});

test('restoring saved conversation enables Continue and Start fresh actions', async t => {
  const { byId } = await bootApp(t, {
    config: { preset: 'general', voice: 'auto', speechEagerness: 'auto', settings: {}, instructions: '' },
    history: [{ role: 'user', text: 'Hello' }, { role: 'assistant', text: 'Hi there!' }],
    cards: [],
    hasStarted: true,
    savedAt: Date.now(),
  });
  assert.equal(byId.get('idle-actions').hidden, false);
  assert.equal(byId.get('continue-btn').hidden, false);
  assert.equal(byId.get('fresh-btn').hidden, false);
});

test('after the content filter ends a call, Continue leaves out the earlier messages', async t => {
  const settle = async () => { for (let i = 0; i < 8; i++) await flush(); };
  let saved;
  const track = t => {
    const connect = globalThis.fetch, sent = [];
    t.mock.method(globalThis, 'fetch', (url, options) => {
      sent.push(JSON.parse(options.body).history.map(message => message.text));
      return connect();
    });
    return sent;
  };
  await t.test('when continuing', async t => {
    const { byId, storageMap, getPeer } = await bootApp(t, {
      config: { preset: 'general', settings: {} }, cards: [], hasStarted: true, savedAt: Date.now(),
      history: [{ role: 'user', text: 'Hello' }, { role: 'assistant', text: 'Hi there!' }],
    });
    const sent = track(t);
    const server = event => getPeer().channel.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(event) }));
    const proceed = async () => {
      byId.get('continue-btn').click();
      await settle();
      server({ type: 'session.started' });
      await settle();
    };
    await proceed();
    server({ type: 'error', error: { code: 'content_filter', message: 'Stopped due to moderation.' } });
    getPeer().channel.dispatchEvent(new Event('close')); // dropped before session.closed arrived
    assert.match(byId.get('notice').textContent, /content filter/);

    await proceed();
    server({ type: 'session.input_transcript.delta', delta: 'New topic', start_ms: 0, end_ms: 500 });
    server({ type: 'session.closed', reason: 'expired' });
    await proceed();
    assert.deepEqual(sent, [['Hello', 'Hi there!'], [], ['New topic']]);
    window.dispatchEvent(new Event('pagehide'));
    saved = JSON.parse(storageMap.get(storageKey));
  });
  await t.test('after a reload', async t => {
    const { byId } = await bootApp(t, saved);
    const sent = track(t);
    byId.get('continue-btn').click();
    await settle();
    assert.deepEqual(sent, [['New topic']]);
  });
});

test('clearing the transcript takes a second, confirming tap', async t => {
  const { byId, storageMap } = await bootApp(t, {
    config: { preset: 'general', voice: 'auto', speechEagerness: 'auto', settings: {}, instructions: '' },
    history: [{ role: 'user', text: 'Hello' }], cards: [], hasStarted: true, savedAt: Date.now(),
  });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const tap = async () => { byId.get('delete-btn').click(); await flush(); };
  await tap();
  await tap(); // an accidental double tap must not confirm
  assert.ok(storageMap.has(storageKey));
  globalThis.document.dispatchEvent(new Event('pointerdown')); // tapping elsewhere cancels
  now += 1000;
  await tap();
  assert.ok(storageMap.has(storageKey));
  now += 1000;
  await tap();
  assert.equal(storageMap.has(storageKey), false);
});

test('closing a page writes unsaved changes but leaves an unchanged conversation alone', async t => {
  const { byId, storageMap, getPeer } = await bootApp(t, {
    config: { preset: 'general', settings: {} }, history: [{ role: 'user', text: 'Hi' }],
    hasStarted: true, savedAt: Date.now(), cards: [],
  });
  const before = storageMap.get(storageKey);
  window.dispatchEvent(new Event('pagehide'));
  assert.equal(storageMap.get(storageKey), before);

  byId.get('continue-btn').click();
  for (let i = 0; i < 8; i++) await flush();
  const receive = event => getPeer().channel.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(event) }));
  receive({ type: 'session.started' });
  receive({ type: 'session.output_transcript.delta', delta: 'Last words', start_ms: 0, end_ms: 500 });
  navigator.locks.request = () => new Promise(() => {}); // the page goes away before the lock is granted
  document.visibilityState = 'hidden';
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new Event('pagehide'));
  assert.equal(JSON.parse(storageMap.get(storageKey)).history.at(-1).text, 'Last words');
});
