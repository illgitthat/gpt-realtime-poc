import { Conversation, recentHistory, validateCard, formatMarkdown } from './conversation.js';
import { ConversationStore, storageKey } from './conversation-store.js';
import { LiveSession } from './live-session.js';
import { AudioMeter } from './audio-meter.js';
import { Sketchpad } from './sketchpad.js';
import { populateVoiceSelect, VALID_VOICES } from './voices.js';
import {
  $, formatElapsed, setOrbLevels, renderCardSurface, renderTranscriptFeed,
  renderPresetIndicators, renderVisualChrome, renderSketchState,
} from './ui.js';

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const CONFLICT_MSG = 'Saved history changed in another tab. Reload to use the latest saved conversation.';
const PREVIEW_NOTICE = 'Preview unavailable · still sharing.';

const store = new ConversationStore();
const meter = new AudioMeter({
  onLevel(levels) {
    setOrbLevels(live.state === 'active' ? levels : { user: 0, assistant: 0, speaker: 'idle' });
  },
});

let preset = 'general';
let config = null;
let conversation = new Conversation();
let cards = [];
let activeCard = null;
let sketchpad = null;
let activity = { working: false, label: '' };
let hasStarted = false;
let resetting = false;
let storageFailed = false;
let restoreFailed = false;
let storageConflict = false;
let historyDirty = false;
let lastVisualNotice = '';
let saveTimer = null;
let callTimer = null;
let callStartedAt = 0;
let restoredCount = 0;
// Messages up to this ID set off the content filter. Sending them again would end the next call too.
let filteredThrough = 0;
let generation = 0;
let focusLost = false;

function showNotice(message, visual = false) {
  lastVisualNotice = visual ? message : '';
  $('notice').textContent = message;
  $('notice').hidden = !message;
}

function readConfig() {
  const settings = preset === 'tutor'
    ? { language: $('language').value.trim(), supportLanguage: $('support-language').value.trim(), level: $('level').value }
    : preset === 'interview'
      ? { role: $('role').value.trim(), interviewStyle: $('interview-style').value }
      : {};
  return {
    preset,
    voice: $('voice').value || 'auto',
    speechEagerness: $('speech-eagerness').value || 'auto',
    settings,
    instructions: $('instructions').value.trim(),
  };
}

function applyConfig(value) {
  const savedPreset = value?.preset ?? value?.mode;
  if (!value || !['general', 'tutor', 'interview'].includes(savedPreset)) {
    throw new Error('Saved settings are invalid.');
  }
  selectPreset(savedPreset);
  const settings = value.settings || {};
  $('language').value = typeof settings.language === 'string' ? settings.language.slice(0, 80) : '';
  $('support-language').value = typeof settings.supportLanguage === 'string' ? settings.supportLanguage.slice(0, 80) : '';
  $('level').value = ['Beginner', 'Intermediate', 'Advanced'].includes(settings.level) ? settings.level : '';
  $('role').value = typeof settings.role === 'string' ? settings.role.slice(0, 160) : '';
  $('interview-style').value = settings.interviewStyle === 'simulation' ? 'simulation' : 'practice';
  $('voice').value = VALID_VOICES.has(value.voice) ? value.voice : 'auto';
  $('speech-eagerness').value = ['auto', 'low', 'medium', 'high'].includes(value.speechEagerness) ? value.speechEagerness : 'auto';
  $('instructions').value = typeof value.instructions === 'string' ? value.instructions.slice(0, 4000) : '';
  return readConfig();
}

function selectPreset(next) {
  preset = next;
  populateVoiceSelect($('voice'), preset);
  renderPresetIndicators(preset, readConfig().settings);
}

function usableMessages() {
  return conversation.messages.filter(message => message.id > filteredThrough);
}

function canContinue() {
  return conversation.messages.length > 0 || cards.length > 0;
}

function startCallTimer() {
  stopCallTimer();
  callStartedAt = Date.now();
  $('status-timer').textContent = '00:00';
  $('status-timer').hidden = false;
  callTimer = setInterval(() => {
    $('status-timer').textContent = formatElapsed(Math.floor((Date.now() - callStartedAt) / 1000));
  }, 1000);
}

function stopCallTimer() {
  clearInterval(callTimer);
  callTimer = null;
  $('status-timer').hidden = true;
}

async function playPreview() {
  const preview = $('visual-preview');
  const stream = preview.srcObject;
  try {
    await preview.play();
    if (preview.srcObject === stream && lastVisualNotice === PREVIEW_NOTICE) showNotice('');
  } catch (error) {
    if (preview.srcObject === stream && error?.name !== 'AbortError') showNotice(PREVIEW_NOTICE, true);
  }
}

const live = new LiveSession({
  audio: $('remote-audio'),
  onState(state) {
    if (state === 'active') {
      if (!hasStarted) {
        hasStarted = true;
        scheduleSave();
      }
      if (!callTimer) startCallTimer();
    } else if (['idle', 'ended', 'error', 'closing'].includes(state)) {
      stopCallTimer();
      meter.stop();
      $('note-form').hidden = true;
      $('note-btn').setAttribute('aria-pressed', 'false');
    }
    render();
  },
  onTranscript(event) {
    if (!conversation.append(event)) return;
    if (conversation.messages.length === 1) render();
    renderFeedAndCaption();
    scheduleSave();
  },
  onCard(card) {
    const stamped = { ...card, afterId: conversation.messages.at(-1)?.id ?? null };
    cards = [...cards.slice(-19), stamped];
    activeCard = stamped;
    $('card-announcement').textContent = `New card: ${stamped.title}`;
    renderFeedAndCaption();
    render();
    scheduleSave();
  },
  onError(message) {
    showNotice(message, /\b(camera|screen|video|sketch)\b/i.test(message));
  },
  onActivity(next) {
    activity = next;
    render();
  },
  onPlayback(blocked) { $('resume-audio').hidden = !blocked; },
  onVideo() { render(); },
  onMute() { render(); },
  onStreams({ local, remote }) {
    if (local || remote) meter.attach({ local, remote });
    else meter.stop();
  },
  onClosed({ confirmed }) {
    if (!confirmed) console.warn('Live session closed without final usage confirmation.');
  },
  onFiltered() {
    filteredThrough = conversation.nextId;
    scheduleSave();
  },
  onIdle() {
    showNotice('Session ended after 10 minutes of inactivity.');
    void flushSave();
  },
});

function renderFeedAndCaption() {
  // A closed drawer is rendered when opened; an empty feed always is, so cleared text leaves the DOM.
  if ($('transcript-dialog').open || !(conversation.messages.length || cards.length)) renderTranscriptFeed(conversation.messages, cards);
  renderCaption();
}

function renderCaption() {
  const last = conversation.messages.at(-1);
  const caption = $('live-caption');
  // Presets open with a question of their own.
  caption.textContent = last?.text ?? (preset === 'general' ? 'Go ahead, I’m listening.' : '');
  caption.dataset.role = last?.role ?? 'user';
  caption.hidden = document.body.dataset.phase !== 'live';
}

function render() {
  const focused = document.activeElement;
  const state = live.state;
  const video = live.videoState;
  const busy = Boolean(live.connection);
  const isLive = busy && ['active', 'disconnected'].includes(state);
  const isConnecting = state === 'permission' || state === 'connecting' || state === 'closing';
  const hasHistory = conversation.messages.length > 0 || cards.length > 0;
  const resumable = canContinue();
  const offline = navigator.onLine === false;

  const phase = isLive ? 'live' : isConnecting ? 'connecting' : state === 'error' ? 'error' : hasHistory ? 'ended' : 'idle';
  document.body.dataset.phase = phase;
  document.body.dataset.state = state;

  // Top bar & live status pill
  const statusPill = $('live-status');
  statusPill.hidden = !isLive && !isConnecting;
  const statusLabels = {
    permission: 'Allow microphone…',
    connecting: 'Connecting…',
    closing: 'Finishing…',
    disconnected: 'Reconnecting…',
    active: activity.working ? activity.label : live.muted ? 'Mic muted' : 'Listening',
  };
  $('status-text').textContent = statusLabels[state] || 'Ready';

  // Preview stream binding
  const preview = $('visual-preview');
  const previewStream = video.active && video.source !== 'sketch' ? video.stream : null;
  if (lastVisualNotice && preview.srcObject !== previewStream) showNotice('');
  if (preview.srcObject !== previewStream) {
    preview.srcObject = previewStream;
    if (previewStream) void playPreview();
  }
  renderVisualChrome(video);
  renderCardSurface(activeCard, { activeSession: state === 'active' });

  // Hero & orb state
  const orbBtn = $('orb-button');
  orbBtn.disabled = resetting || offline || isLive || isConnecting;
  orbBtn.setAttribute('aria-label', isLive ? 'In a call' : isConnecting ? 'Connecting' : resumable ? 'Continue conversation' : 'Start conversation');

  $('hero-copy').hidden = isLive;
  if (state === 'permission') {
    $('hero-title').textContent = 'Allow microphone';
    $('hero-subtitle').textContent = 'Grant access to begin talking.';
  } else if (state === 'connecting') {
    $('hero-title').textContent = 'Connecting…';
    $('hero-subtitle').textContent = 'Opening live audio and vision.';
  } else if (state === 'closing') {
    $('hero-title').textContent = 'Finishing…';
    $('hero-subtitle').textContent = 'Saving conversation details.';
  } else if (state === 'error' && resumable) {
    $('hero-title').textContent = 'Connection paused';
    $('hero-subtitle').textContent = 'Reconnect to continue where you left off.';
  } else if (resumable) {
    $('hero-title').textContent = 'Ready to continue';
    $('hero-subtitle').textContent = 'Pick up your conversation or start fresh.';
  } else {
    $('hero-title').textContent = 'Tap to talk';
    const subtitles = {
      general: 'Speak naturally, or share your camera, screen, or a sketch.',
      tutor: 'Practice speaking, reading, or writing with native feedback.',
      interview: 'Talk through answers or sketch architecture on the canvas.',
    };
    $('hero-subtitle').textContent = subtitles[preset];
  }

  const showPresetUi = !busy && !isConnecting;
  $('preset-chips').hidden = !showPresetUi || Boolean(activeCard);
  renderPresetIndicators(preset, readConfig().settings);
  if (!showPresetUi || activeCard) $('preset-detail-chip').hidden = true;
  $('preset-pill').disabled = resetting;

  renderCaption();

  // Bottom dock controls
  const showChoice = !busy && !isConnecting && resumable;
  $('idle-actions').hidden = !showChoice;
  $('continue-btn').hidden = !showChoice;
  $('continue-btn').textContent = state === 'error' ? 'Reconnect' : 'Continue';
  $('continue-btn').disabled = resetting || offline;
  $('fresh-btn').hidden = !showChoice;
  $('fresh-btn').disabled = resetting || offline;

  $('connecting-actions').hidden = !isConnecting || state === 'closing';

  $('live-dock').hidden = !isLive;
  $('mute-btn').disabled = state !== 'active';
  $('mute-btn').setAttribute('aria-pressed', String(live.muted));
  $('mute-btn').setAttribute('aria-label', live.muted ? 'Unmute microphone' : 'Mute microphone');
  $('mute-label').textContent = live.muted ? 'Unmute' : 'Mute';

  const canCamera = video.available && typeof navigator.mediaDevices?.getUserMedia === 'function';
  const canScreen = video.available && typeof navigator.mediaDevices?.getDisplayMedia === 'function';
  const canSketch = video.available && (typeof HTMLCanvasElement === 'undefined' || typeof $('sketchpad')?.captureStream === 'function');

  $('camera-btn').hidden = !canCamera && !video.available;
  // A picker that never answers must not lock sharing, so its own button cancels it.
  const waiting = video.source === video.pending ? null : video.pending;
  $('camera-label').textContent = waiting === 'camera' ? 'Cancel' : 'Camera';
  $('screen-label').textContent = waiting === 'screen' ? 'Cancel' : 'Screen';
  $('camera-btn').setAttribute('aria-label', waiting === 'camera' ? 'Cancel camera request' : 'Share camera');
  $('screen-btn').setAttribute('aria-label', waiting === 'screen' ? 'Cancel screen request' : 'Share screen');
  $('camera-btn').disabled = !canCamera || (video.busy && waiting !== 'camera') || state !== 'active';
  $('camera-btn').setAttribute('aria-pressed', String(video.source === 'camera'));

  $('screen-btn').hidden = typeof navigator.mediaDevices?.getDisplayMedia !== 'function';
  $('screen-btn').disabled = !canScreen || (video.busy && waiting !== 'screen') || state !== 'active';
  $('screen-btn').setAttribute('aria-pressed', String(video.source === 'screen'));

  $('sketch-btn').disabled = !canSketch || video.busy || state !== 'active';
  $('sketch-btn').setAttribute('aria-pressed', String(video.source === 'sketch'));

  $('note-btn').disabled = state !== 'active';
  $('end-btn').disabled = state === 'closing';

  // Settings lock & drawer actions
  const locked = busy && state !== 'closing';
  $('settings-fieldset').disabled = locked || resetting;
  $('settings-lock-note').hidden = !locked;
  $('export-btn').disabled = !hasHistory;
  $('delete-btn').disabled = (!hasHistory && !restoreFailed) || resetting || state === 'closing';
  $('offline-note').hidden = !offline;
  $('context-note').hidden = state !== 'active' || !restoredCount;
  $('context-note').textContent = restoredCount ? `Restored ${restoredCount} recent messages.` : '';

  // Keep keyboard users in place when the control they used goes away.
  if (focused && focused !== document.body) focusLost = focused.disabled || !focused.getClientRects().length;
  if (focusLost) {
    const target = $(isLive ? 'mute-btn' : isConnecting ? 'cancel-btn' : resumable ? 'continue-btn' : 'orb-button');
    target.focus();
    focusLost = document.activeElement !== target; // nothing is focusable while a call is closing
  }
}

// A blank sheet takes the shape of the space it has. A sheet with content keeps its shape.
function fitSheet() {
  const stage = $('visual-stage');
  if (!sketchpad || !stage.clientHeight) return;
  if (sketchpad.isEmpty) {
    const toolsBeside = getComputedStyle(stage).flexDirection === 'row';
    const width = stage.clientWidth - (toolsBeside ? 106 : 0);
    const height = Math.max(1, stage.clientHeight - (toolsBeside ? 0 : 62));
    const ratio = Math.min(1.6, Math.max(.85, width / height));
    sketchpad.resize(Math.round(Math.sqrt(576000 * ratio)), Math.round(Math.sqrt(576000 / ratio)));
  }
  stage.style.setProperty('--sheet', $('sketchpad').width / $('sketchpad').height);
}
if (typeof ResizeObserver === 'function') new ResizeObserver(fitSheet).observe($('visual-stage'));

async function openSketch() {
  try {
    sketchpad ??= new Sketchpad($('sketchpad'), {
      onChange(state) {
        if (!state.empty || $('sketch-hint').dataset.empty === 'false') live.noteActivity();
        renderSketchState(state);
      },
    });
    renderSketchState({
      empty: sketchpad.isEmpty, hasInk: sketchpad.hasInk, hasImage: sketchpad.hasImage,
      canUndo: sketchpad.canUndo, tool: sketchpad.tool, color: sketchpad.color,
    });
    const ok = await live.startVideoStream(sketchpad.startStream(), {
      source: 'sketch', ownsTrack: false, onStop: sketchpad.stopStream,
    });
    if (!ok) sketchpad?.stopStream();
  } catch {
    sketchpad?.stopStream();
    showNotice('Could not open the sketchpad. You can keep talking.', true);
  }
}

function loadPhotoIntoSketch(file) {
  if (!file || !file.type?.startsWith('image/')) return;
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => {
    URL.revokeObjectURL(url);
    sketchpad?.setImage(img);
    live.noteActivity();
  };
  img.onerror = () => {
    URL.revokeObjectURL(url);
    showNotice('Could not load that image.', true);
  };
  img.src = url;
}

function destroySketch() {
  sketchpad?.destroy();
  sketchpad = null;
}

// Persistence
function savedSnapshot() {
  const history = recentHistory(conversation.messages);
  const offset = conversation.messages.length - history.length;
  return {
    config,
    history,
    hasStarted,
    filtered: Math.max(0, history.length - usableMessages().length),
    savedAt: Date.now(),
    cards: cards.map(({ afterId, ...card }) => ({
      ...card,
      after: Math.max(-1, conversation.messages.findIndex(m => m.id === afterId) - offset),
    })),
  };
}

function conflictNotice() {
  if (!storageConflict) showNotice(CONFLICT_MSG);
  storageConflict = true;
}

async function persist(action, value) {
  const current = generation;
  try {
    const changed = await store[action](value);
    if (current !== generation) return changed;
    if (!changed) conflictNotice();
    else {
      restoreFailed = false;
      if (action === 'claim') {
        store.observe();
        if (store.stale) { conflictNotice(); return false; }
        storageConflict = false;
        if ($('notice').textContent === CONFLICT_MSG) showNotice('');
        if (hasStarted || conversation.messages.length || cards.length) scheduleSave();
      }
    }
    return changed;
  } catch (error) {
    if (current === generation && !storageFailed) {
      showNotice(`Could not ${action === 'clear' ? 'clear' : 'save'} history on this device. ${error.message}`);
      storageFailed = true;
    }
    return false;
  }
}

function scheduleSave() {
  historyDirty = {};
  if (saveTimer || storageConflict) return;
  saveTimer = setTimeout(() => { saveTimer = null; void flushSave(); }, 500);
}

function flushSave() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (!historyDirty || !config || storageConflict) return Promise.resolve();
  // Stay dirty until the write lands, so pagehide can finish a queued save.
  const change = historyDirty;
  return persist('save', savedSnapshot()).then(saved => {
    if (saved && historyDirty === change) historyDirty = false;
  });
}

function restore() {
  try {
    const saved = store.read();
    if (!saved) return;
    const savedAt = Number(saved.savedAt);
    if (Number.isFinite(savedAt) && savedAt > 0 && Date.now() - savedAt >= RETENTION_MS) {
      void persist('clear');
      return;
    }
    if (!Array.isArray(saved.history)) throw new Error('Saved history is invalid.');
    config = applyConfig(saved.config);
    conversation = new Conversation(saved.history);
    cards = Array.isArray(saved.cards) ? saved.cards.slice(-20).flatMap(value => {
      const { card } = validateCard(value);
      if (!card) return [];
      const afterId = Number.isInteger(value.after)
        ? conversation.messages[value.after]?.id ?? null : conversation.messages.at(-1)?.id ?? null;
      return [{ ...card, afterId }];
    }) : [];
    activeCard = cards.at(-1) ?? null;
    hasStarted = saved.hasStarted === true;
    filteredThrough = Number(saved.filtered) || 0;
  } catch (error) {
    config = null;
    restoreFailed = true;
    showNotice(`Could not restore saved history. ${error.message} Open Transcript → Clear to reset.`);
  }
}

function resetConversation() {
  destroySketch();
  generation++;
  clearTimeout(saveTimer);
  saveTimer = null;
  historyDirty = false;
  config = null;
  hasStarted = false;
  restoredCount = 0;
  filteredThrough = 0;
  conversation = new Conversation();
  cards = [];
  activeCard = null;
  activity = { working: false, label: '' };
  storageConflict = storageFailed = false;
  live.setMuted(false);
  setOrbLevels({ user: 0, assistant: 0, speaker: 'idle' });
}

function start(resume = false) {
  if (live.connection || resetting) return;
  if (resume && !canContinue()) return;
  if ($('settings-dialog').open) $('settings-dialog').close();
  if ($('transcript-dialog').open) $('transcript-dialog').close();
  showNotice('');
  if (!resume) {
    const selected = readConfig();
    resetConversation();
    config = selected;
    renderFeedAndCaption();
    void persist('claim', savedSnapshot());
  } else config = readConfig();
  const history = resume ? recentHistory(usableMessages()) : [];
  restoredCount = history.length;
  conversation.beginTransport();
  return live.start(config, history, { opening: !hasStarted && !history.length });
}

async function clearConversation() {
  if (resetting) return;
  resetting = true;
  render();
  await live.stop();
  clearTimeout(saveTimer);
  saveTimer = null;
  historyDirty = false;
  const deleted = await persist('clear');
  if (deleted) resetConversation();
  restoreFailed = !deleted;
  if (deleted) showNotice('');
  live.setState('idle');
  resetting = false;
  renderFeedAndCaption();
  render();
}

function observeHistory() {
  try {
    if (!store.observe()) return;
    clearTimeout(saveTimer);
    saveTimer = null;
    historyDirty = false;
    conflictNotice();
  } catch (error) {
    if (!storageFailed) showNotice(`Could not check saved history. ${error.message}`);
    storageFailed = true;
  }
}

// Erasing a conversation cannot be undone, so it takes a second, separate tap.
// Taps do not move focus on iOS, so blur alone cannot disarm the question.
function confirmTap(id, question, action) {
  const button = $(id), label = button.textContent;
  let armedAt = 0, timer;
  const disarm = () => {
    clearTimeout(timer);
    armedAt = 0;
    button.textContent = label;
  };
  document.addEventListener('pointerdown', event => { if (event.target !== button) disarm(); });
  $('transcript-dialog').addEventListener('close', disarm);
  button.addEventListener('blur', disarm);
  button.addEventListener('click', () => {
    if (!armedAt) {
      armedAt = Date.now();
      button.textContent = question;
      timer = setTimeout(disarm, 5000);
    } else if (Date.now() - armedAt > 500) { // a double tap is not a confirmation
      disarm();
      action();
    }
  });
}

// Event bindings
$('orb-button').addEventListener('click', () => { void start(canContinue()); });
$('continue-btn').addEventListener('click', () => { void start(true); });
confirmTap('fresh-btn', 'Erase and start?', () => { void start(false); });
$('cancel-btn').addEventListener('click', () => { void live.stop(); });
$('end-btn').addEventListener('click', () => { void live.stop().then(flushSave); });
$('mute-btn').addEventListener('click', () => live.setMuted(!live.muted));

$('camera-btn').addEventListener('click', () => {
  if (live.videoState.source === 'camera') void live.stopVideo();
  else if (live.videoState.pending === 'camera') live.cancelVideoRequest();
  else void live.startCamera();
});
$('screen-btn').addEventListener('click', () => {
  if (live.videoState.source === 'screen') void live.stopVideo();
  else if (live.videoState.pending === 'screen') live.cancelVideoRequest();
  else void live.startScreen();
});
$('sketch-btn').addEventListener('click', () => {
  if (live.videoState.source === 'sketch') void live.stopVideo();
  else void openSketch();
});
$('flip-camera').addEventListener('click', () => { void live.flipCamera(); });
$('stop-visual').addEventListener('click', () => {
  const { source } = live.videoState;
  void live.stopVideo().then(() => $(`${source}-btn`)?.focus());
});

$('note-btn').addEventListener('click', () => {
  const open = $('note-form').hidden;
  $('note-form').hidden = !open;
  $('note-btn').setAttribute('aria-pressed', String(open));
  if (open) $('note-input').focus();
});
$('note-form').addEventListener('submit', event => {
  event.preventDefault();
  const text = $('note-input').value.trim();
  if (!text) return;
  if (live.sendNote(text)) {
    conversation.addLocal('user', text);
    renderFeedAndCaption();
    scheduleSave();
    $('note-input').value = '';
    $('note-form').hidden = true;
    $('note-btn').setAttribute('aria-pressed', 'false');
    if (window.matchMedia?.('(hover: hover)').matches) $('note-btn').focus();
  }
});
$('note-input').addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    $('note-form').hidden = true;
    $('note-btn').setAttribute('aria-pressed', 'false');
    $('note-btn').focus();
  }
});

// Sketch controls + paste/drop photo
document.querySelectorAll('[data-ink]').forEach(btn => {
  btn.addEventListener('click', () => sketchpad?.setColor(btn.dataset.ink));
});
$('sketch-eraser').addEventListener('click', () => {
  if (sketchpad) sketchpad.setTool(sketchpad.tool === 'eraser' ? 'pen' : 'eraser');
});
$('sketch-undo').addEventListener('click', () => sketchpad?.undo());
$('sketch-clear').addEventListener('click', () => sketchpad?.clear());
$('sketch-photo').addEventListener('click', () => $('sketch-photo-input').click());
$('sketch-photo-input').addEventListener('change', event => {
  const file = event.target.files?.[0];
  if (file) loadPhotoIntoSketch(file);
  event.target.value = '';
});
$('sketch-wrap').addEventListener('dragover', event => { event.preventDefault(); });
$('sketch-wrap').addEventListener('drop', event => {
  event.preventDefault();
  const file = event.dataTransfer?.files?.[0];
  if (file) loadPhotoIntoSketch(file);
});
document.addEventListener('paste', event => {
  if (live.videoState.source !== 'sketch') return;
  const item = [...(event.clipboardData?.items || [])].find(entry => entry.type?.startsWith('image/'));
  const file = item?.getAsFile?.();
  if (file) loadPhotoIntoSketch(file);
});

// Card actions
$('card-replay').addEventListener('click', () => {
  if (activeCard?.kind === 'phrase') live.repeatPhrase(activeCard);
});
$('card-dismiss').addEventListener('click', () => {
  activeCard = null;
  render();
});

// Presets & dialogs
const handlePresetSelect = next => {
  if (live.connection && live.state !== 'closing') return;
  if (resetting) return;
  selectPreset(next);
  render();
};
document.querySelectorAll('[data-preset]').forEach(btn => {
  btn.addEventListener('click', () => handlePresetSelect(btn.dataset.preset));
});
document.querySelectorAll('[data-setting-preset]').forEach(btn => {
  btn.addEventListener('click', () => handlePresetSelect(btn.dataset.settingPreset));
});

const openSettings = () => {
  const dialog = $('settings-dialog');
  if (!dialog.open) dialog.showModal();
};
$('open-settings').addEventListener('click', openSettings);
$('preset-pill').addEventListener('click', openSettings);
$('preset-detail-chip').addEventListener('click', () => {
  openSettings();
  $(preset === 'tutor' ? 'language' : 'role').focus();
});
$('close-settings').addEventListener('click', () => $('settings-dialog').close());
$('settings-fieldset').addEventListener('input', () => render());
$('settings-fieldset').addEventListener('change', () => render());

$('open-transcript').addEventListener('click', () => {
  const dialog = $('transcript-dialog');
  if (!dialog.open) {
    renderTranscriptFeed(conversation.messages, cards);
    dialog.showModal();
    $('transcript-feed').scrollTop = $('transcript-feed').scrollHeight;
  }
});
$('close-transcript').addEventListener('click', () => $('transcript-dialog').close());

// Close dialogs on backdrop click
for (const id of ['settings-dialog', 'transcript-dialog']) {
  $(id).addEventListener('click', event => {
    if (event.target === $(id)) $(id).close();
  });
}

confirmTap('delete-btn', 'Clear all?', () => {
  $('transcript-dialog').close();
  void clearConversation();
});
$('export-btn').addEventListener('click', () => {
  const exported = new Date();
  const pad = value => String(value).padStart(2, '0');
  const stamp = `${exported.getFullYear()}-${pad(exported.getMonth() + 1)}-${pad(exported.getDate())}_${pad(exported.getHours())}-${pad(exported.getMinutes())}`;
  const markdown = formatMarkdown({ messages: conversation.messages, cards, date: exported });
  const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `live-conversation-${stamp}.md`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

// Safari zooms on a double tap over disabled buttons and the canvas unless the page listens for it.
document.addEventListener('dblclick', () => {});
$('resume-audio').addEventListener('click', () => { void live.resumePlayback(); });
window.addEventListener('storage', event => { if (event.key === storageKey || event.key === null) observeHistory(); });
window.addEventListener('offline', () => { live.checkHealth(false); render(); });
window.addEventListener('online', () => { live.checkHealth(true); render(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') { void flushSave(); return; }
  observeHistory();
  live.checkHealth();
  if (live.connection) void live.resumePlayback();
  const video = live.videoState;
  if (video.active && video.source !== 'sketch') void playPreview();
  render();
});
window.addEventListener('pagehide', () => {
  clearTimeout(saveTimer);
  saveTimer = null;
  stopCallTimer();
  meter.stop();
  try { if (historyDirty && config && !storageConflict) store.saveNow(savedSnapshot()); } catch { /* Storage is full or blocked. */ }
  void live.stop({ immediate: true });
  destroySketch();
});
window.addEventListener('pageshow', () => { observeHistory(); render(); });

populateVoiceSelect($('voice'), preset);
restore();
renderFeedAndCaption();
render();
