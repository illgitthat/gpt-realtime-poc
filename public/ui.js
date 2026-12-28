import { languageTag } from './conversation.js';

export const $ = id => document.getElementById(id);

const PRESET_TITLES = { general: 'General', tutor: 'Language tutor', interview: 'Interview' };
const SOURCE_LABELS = { camera: 'Camera', screen: 'Screen', sketch: 'Sketch' };
const KIND_EYEBROWS = { note: 'Note', phrase: 'Phrase', prompt: 'Question' };

export function formatElapsed(seconds) {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function setOrbLevels({ user, assistant, speaker }) {
  // Scoped to the orb: on the root, these inherited properties restyle the whole document.
  const { style } = $('orb-button');
  style.setProperty('--user-level', user.toFixed(3));
  style.setProperty('--ai-level', assistant.toFixed(3));
  if (document.body.dataset.speaker !== speaker) document.body.dataset.speaker = speaker;
}

// One block per line, so "1." and "•" lines can hang their indent.
function setLines(element, text) {
  element.replaceChildren(...text.split('\n').filter(line => line.trim()).map(line => {
    const span = document.createElement('span');
    if (/^\s*(\d+[.)]|[-•*])\s/.test(line)) span.className = 'list-line';
    span.textContent = line;
    return span;
  }));
}

export function renderCardSurface(card, { activeSession }) {
  const container = $('live-card');
  document.body.dataset.card = String(Boolean(card));
  container.hidden = !card;
  if (!card) return;

  container.dataset.kind = card.kind;
  $('card-eyebrow').textContent = card.eyebrow || card.language || KIND_EYEBROWS[card.kind] || 'Note';
  $('card-title').textContent = card.title;
  $('card-title').lang = languageTag(card.language);

  $('card-reading').textContent = card.reading || '';
  $('card-reading').hidden = !card.reading;

  setLines($('card-body'), card.body || '');
  $('card-body').hidden = !card.body;

  const sourcesEl = $('card-sources');
  sourcesEl.innerHTML = '';
  if (card.sources?.length) {
    for (const source of card.sources) {
      const link = document.createElement('a');
      link.className = 'source-chip';
      link.href = source.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = `${source.label} ↗`;
      sourcesEl.append(link);
    }
    sourcesEl.hidden = false;
  } else {
    sourcesEl.hidden = true;
  }

  const replay = $('card-replay');
  replay.hidden = card.kind !== 'phrase' || !activeSession;
}

const feedNodes = new WeakMap();

export function renderTranscriptFeed(messages, cards) {
  const feed = $('transcript-feed');
  const empty = $('transcript-empty');
  const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 64;
  const ids = new Set(messages.map(m => m.id));
  const nodes = [];

  const cardNode = card => {
    if (feedNodes.has(card)) return feedNodes.get(card);
    const article = document.createElement('article');
    article.className = 'feed-card';
    const eyebrow = document.createElement('span');
    eyebrow.className = 'card-eyebrow';
    eyebrow.textContent = card.eyebrow || card.language || KIND_EYEBROWS[card.kind] || 'Note';
    const title = document.createElement('p');
    title.className = 'feed-card-title';
    title.dir = 'auto';
    title.lang = languageTag(card.language);
    title.textContent = card.title;
    article.append(eyebrow, title);
    const meta = [card.reading, card.body].filter(Boolean).join('\n');
    if (meta) {
      const p = document.createElement('p');
      p.className = 'feed-card-meta';
      p.dir = 'auto';
      setLines(p, meta);
      article.append(p);
    }
    if (card.sources?.length) {
      const row = document.createElement('div');
      row.className = 'card-sources';
      for (const source of card.sources) {
        const a = document.createElement('a');
        a.className = 'source-chip';
        a.href = source.url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = `${source.label} ↗`;
        row.append(a);
      }
      article.append(row);
    }
    feedNodes.set(card, article);
    return article;
  };

  for (const card of cards.filter(c => !ids.has(c.afterId))) nodes.push(cardNode(card));
  for (const msg of messages) {
    let article = feedNodes.get(msg);
    if (!article) {
      article = document.createElement('article');
      article.className = `msg msg-${msg.role}`;
      const role = document.createElement('span');
      role.className = 'msg-role';
      role.textContent = msg.role === 'user' ? 'You' : 'Assistant';
      const p = document.createElement('p');
      p.dir = 'auto';
      article.append(role, p);
      feedNodes.set(msg, article);
    }
    const p = article.children[1];
    if (p.textContent !== msg.text) p.textContent = msg.text;
    nodes.push(article);
    for (const card of cards.filter(c => c.afterId === msg.id)) nodes.push(cardNode(card));
  }

  empty.hidden = nodes.length > 0;
  const keep = new Set([empty, ...nodes]);
  for (const child of [...feed.children]) if (!keep.has(child)) child.remove();
  nodes.forEach((node, i) => {
    const current = feed.children[i + 1];
    if (current !== node) feed.insertBefore(node, current ?? null);
  });
  if (nearBottom && $('transcript-dialog').open) feed.scrollTop = feed.scrollHeight;
}

export function renderPresetIndicators(preset, settings) {
  document.querySelectorAll('[data-preset]').forEach(btn => {
    btn.setAttribute('aria-pressed', String(btn.dataset.preset === preset));
  });
  document.querySelectorAll('[data-setting-preset]').forEach(btn => {
    btn.setAttribute('aria-pressed', String(btn.dataset.settingPreset === preset));
  });
  $('tutor-fields').hidden = preset !== 'tutor';
  $('interview-fields').hidden = preset !== 'interview';

  const summary = preset === 'tutor'
    ? settings.language && [settings.language, settings.level].filter(Boolean).join(' · ')
    : preset === 'interview'
      ? settings.role && [settings.role, settings.interviewStyle === 'simulation' ? 'Simulation' : 'Practice'].join(' · ')
      : '';

  const pill = $('preset-pill');
  pill.hidden = preset === 'general';
  pill.textContent = [PRESET_TITLES[preset], summary].filter(Boolean).join(' · ');

  const detailChip = $('preset-detail-chip');
  detailChip.hidden = preset === 'general';
  detailChip.textContent = summary || (preset === 'tutor' ? 'Choose a language' : 'Choose a role');
}

export function renderVisualChrome(video) {
  const stage = video.active ? video.source : 'orb';
  document.body.dataset.stage = stage;
  $('orb-stage').hidden = video.active;
  $('visual-stage').hidden = !video.active;
  $('visual-source-label').textContent = SOURCE_LABELS[video.source] || '';
  $('flip-camera').hidden = video.source !== 'camera';
  $('flip-camera').disabled = video.busy;

  const isSketch = video.source === 'sketch';
  $('visual-preview').hidden = !video.active || isSketch;
  $('visual-preview').dataset.mirrored = String(video.source === 'camera' && video.facingMode === 'user');
  $('sketch-wrap').hidden = !isSketch;
  $('sketch-tools').hidden = !isSketch;
}

export function renderSketchState({ empty, hasInk, canUndo, tool, color }) {
  $('sketch-hint').dataset.empty = String(empty);
  $('sketch-undo').disabled = !canUndo;
  $('sketch-clear').disabled = empty;
  $('sketch-eraser').disabled = !hasInk;
  $('sketch-eraser').setAttribute('aria-pressed', String(tool === 'eraser'));
  document.querySelectorAll('[data-ink]').forEach(btn => {
    btn.setAttribute('aria-pressed', String(tool === 'pen' && btn.dataset.ink === color));
  });
}
