export function recentHistory(messages) {
  const selected = [];
  const encoder = new TextEncoder();
  let remaining = 7600;
  for (let i = messages.length - 1; i >= 0 && selected.length < 24 && remaining > 0; i--) {
    const message = messages[i];
    if (!message || !['user', 'assistant'].includes(message.role) || typeof message.text !== 'string') continue;
    let text = message.text.trim();
    if (!text) continue;
    const bytes = encoder.encode(text);
    const clipped = bytes.length > remaining;
    if (clipped) {
      if (selected.length) break;
      let start = bytes.length - remaining;
      while ((bytes[start] & 0xc0) === 0x80) start++;
      text = new TextDecoder().decode(bytes.subarray(start));
    }
    if (text) selected.unshift({ role: message.role, text });
    remaining -= encoder.encode(text).length;
    if (clipped) break;
  }
  return selected;
}

export class Conversation {
  constructor(history = []) {
    this.nextId = 0;
    this.messages = recentHistory(history).map(message => ({ ...message, id: ++this.nextId, fragments: [] }));
    this.beginTransport();
  }

  beginTransport() {
    this.transport = (this.transport || 0) + 1;
    this.seen = new Set();
  }

  addLocal(role, text) {
    const cleaned = typeof text === 'string' ? text.trim() : '';
    if (!cleaned || !['user', 'assistant'].includes(role)) return null;
    const message = { id: ++this.nextId, role, text: cleaned, fragments: [], start: null, end: null, transport: this.transport };
    this.messages.push(message);
    this.#trim();
    return message;
  }

  append(event) {
    const role = event.type === 'session.input_transcript.delta' ? 'user'
      : event.type === 'session.output_transcript.delta' ? 'assistant' : null;
    if (!role || typeof event.delta !== 'string' || !event.delta) return null;
    const start = Number.isFinite(event.start_ms) ? event.start_ms : null;
    const end = Number.isFinite(event.end_ms) ? event.end_ms : start;
    const key = event.event_id || (start !== null ? JSON.stringify([role, start, end, event.delta]) : null);
    if (key && this.seen.has(key)) return null;
    if (key) this.seen.add(key);
    if (this.seen.size > 3000) this.seen.delete(this.seen.values().next().value);

    let message;
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const candidate = this.messages[i];
      if (candidate.transport !== this.transport || candidate.role !== role) continue;
      if (start === null) {
        if (i === this.messages.length - 1 && candidate.start === null) message = candidate;
        break;
      }
      if (candidate.start === null || start > candidate.end + 1400 || end < candidate.start - 1400) continue;
      const switched = this.messages.slice(i + 1).some(other =>
        other.transport === this.transport && other.role !== role &&
        // A typed note has no timing: speech resuming after a gap is the answer to it.
        (other.start === null ? start !== null && start > candidate.end + 300 : other.end > candidate.end && other.end <= start &&
        !(role === 'user' && other.end - other.start <= 900 && other.text.length <= 40 &&
          !/[.!?。！？]["'”’»）)]*\s*$/u.test(candidate.text))));
      if (!switched) message = candidate;
      if (message) break;
    }
    if (!message) {
      message = { id: ++this.nextId, role, text: '', fragments: [], start, end, transport: this.transport };
      this.messages.push(message);
    }
    message.fragments.push({ delta: event.delta, start_ms: start, end_ms: end });
    message.fragments.sort((a, b) => (a.start_ms ?? Infinity) - (b.start_ms ?? Infinity));
    message.text = message.fragments.map(fragment => fragment.delta).join('').trimStart();
    if (start !== null) {
      message.start = message.start === null ? start : Math.min(message.start, start);
      message.end = Math.max(message.end ?? end, end);
      const index = this.messages.indexOf(message);
      const position = this.messages.findIndex(existing => existing.transport === this.transport &&
        existing.start !== null &&
        (existing.start > message.start || (existing.start === message.start && role === 'user' && existing.role === 'assistant')));
      if (position !== -1 && position < index) {
        this.messages.splice(index, 1);
        this.messages.splice(position, 0, message);
      }
    }
    this.#trim();
    return message;
  }

  #trim() {
    while (this.messages.length > 160 || (this.messages.length > 1 && this.messages.reduce((sum, item) => sum + item.text.length, 0) > 64000)) {
      this.messages.shift();
    }
  }
}

const LANGUAGE_TAGS = {
  chinese: 'zh', mandarin: 'zh', 'mandarin chinese': 'zh', '中文': 'zh', '普通话': 'zh',
  spanish: 'es', 'español': 'es', english: 'en', french: 'fr', 'français': 'fr',
  japanese: 'ja', '日本語': 'ja', korean: 'ko', '한국어': 'ko', arabic: 'ar', 'العربية': 'ar',
  german: 'de', 'deutsch': 'de', portuguese: 'pt', 'português': 'pt', hindi: 'hi',
  italian: 'it', russian: 'ru', ukrainian: 'uk', vietnamese: 'vi', thai: 'th',
  turkish: 'tr', dutch: 'nl', polish: 'pl', indonesian: 'id', hebrew: 'he',
};

export function languageTag(language) {
  const text = (language || '').trim();
  if (!text) return '';
  if (LANGUAGE_TAGS[text.toLowerCase()]) return LANGUAGE_TAGS[text.toLowerCase()];
  if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(text)) return '';
  try { return Intl.getCanonicalLocales(text)[0] || ''; } catch { return ''; }
}

function safeSourceUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 400) return '';
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'https:' || url.username || url.password) return '';
    return url.toString();
  } catch {
    return '';
  }
}

export function validateCard(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { error: 'Card must be an object.' };
  if (!['note', 'phrase', 'prompt'].includes(value.kind)) return { error: 'Invalid card kind.' };
  const limits = { eyebrow: 60, title: 240, reading: 200, body: 800, language: 60 };
  const card = { kind: value.kind, sources: [] };
  for (const [key, max] of Object.entries(limits)) {
    const raw = value[key] ?? '';
    if (typeof raw !== 'string' || raw.length > max) {
      return { error: `Invalid ${key}: expected text up to ${max} characters.` };
    }
    card[key] = raw.trim();
  }
  if (!card.title) return { error: 'Card title must not be empty.' };
  if (value.sources !== undefined) {
    if (!Array.isArray(value.sources)) return { error: 'Card sources must be an array.' };
    for (const item of value.sources.slice(0, 4)) {
      if (!item || typeof item !== 'object') continue;
      const url = safeSourceUrl(item.url);
      if (!url) continue;
      const label = typeof item.label === 'string' && item.label.trim()
        ? item.label.trim().slice(0, 80) : new URL(url).hostname.replace(/^www\./, '');
      card.sources.push({ label, url });
    }
  }
  return { card };
}

export function runDisplayTool(item, onCard) {
  if (item.name !== 'show_card') return { shown: false, error: 'Unknown display tool.' };
  if (typeof item.arguments !== 'string' || item.arguments.length > 12000) {
    return { shown: false, error: 'Invalid display arguments.' };
  }
  let args;
  try { args = JSON.parse(item.arguments); } catch { return { shown: false, error: 'Display arguments are not valid JSON.' }; }
  const { card, error } = validateCard(args);
  if (error) return { shown: false, error };
  try {
    onCard(card);
    return { shown: true };
  } catch (err) {
    return { shown: false, error: `Could not display card: ${err.message || 'render failed'}` };
  }
}

export function formatMarkdown({ messages = [], cards = [], date = new Date() } = {}) {
  const displayTime = new Intl.DateTimeFormat(undefined, {
    year: 'numeric', month: 'long', day: 'numeric',
    hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  }).format(date);
  const sections = ['# Live conversation', `**Exported:** ${displayTime}`];
  const transcript = messages
    .map(message => `## ${message.role === 'user' ? 'You' : 'Assistant'}\n\n${message.text}`)
    .join('\n\n');
  if (transcript) sections.push(transcript);
  if (cards.length) {
    const rendered = cards.map(card => {
      const lines = [`### ${card.title}`];
      if (card.eyebrow) lines.push(`*${card.eyebrow}*`);
      if (card.reading) lines.push(`- **Reading:** ${card.reading}`);
      if (card.body) lines.push('', card.body);
      if (card.sources?.length) {
        lines.push('', ...card.sources.map(source => `- [${source.label}](${source.url})`));
      }
      return lines.join('\n');
    }).join('\n\n');
    sections.push(`## Cards\n\n${rendered}`);
  }
  return `${sections.join('\n\n')}\n`;
}
