import { buildPrompts, showCardTool, type Preset, type PresetSettings, type ReplyPace } from "./prompts.ts";

export const MAX_REQUEST_BYTES = 128 * 1024;

export interface LiveEnv {
  AZURE_OPENAI_BASE_URL?: string;
  AZURE_OPENAI_API_KEY?: string;
  AZURE_OPENAI_DEPLOYMENT_NAME?: string;
  AZURE_OPENAI_REASONING_DEPLOYMENT_NAME?: string;
  WEBIQ_API_KEY?: string;
  WEBIQ_MCP_URL?: string;
  INCLUDE_INPUT_AUDIO?: string;
}

export interface LiveConnection {
  session: { id: string };
  transport: { type: "webrtc"; sdp: string };
}

const PRESETS = new Set<Preset>(["general", "tutor", "interview"]);
const SETTING_KEYS = new Set<keyof PresetSettings>(["language", "supportLanguage", "level", "role", "interviewStyle"]);
const PRESET_SETTINGS: Record<Preset, Set<keyof PresetSettings>> = {
  general: new Set(),
  tutor: new Set(["language", "supportLanguage", "level"]),
  interview: new Set(["role", "interviewStyle"]),
};

const TUTOR_VOICES: Record<string, string[]> = {
  bailin: ["chinese", "mandarin", "mandarin chinese", "中文", "普通话", "zh"],
  luciernaga: ["spanish", "español", "es"],
  brise: ["french", "français", "fr"],
  harema: ["japanese", "日本語", "ja"],
  noeul: ["korean", "한국어", "ko"],
  nuri: ["german", "deutsch", "de"],
  yomna: ["arabic", "العربية", "ar"],
  nira: ["hindi", "hi"],
  bossa: ["portuguese", "português", "pt"],
  yaz: ["turkish", "tr"],
};

const VOICES = new Set([
  ...Object.keys(TUTOR_VOICES),
  "marin", "pearl", "quartz", "ripple", "halo", "vesper", "aabha", "willow", "stone",
  "gleam", "meridian", "beacon", "delta", "cinder", "nader", "tempo", "calandria",
  "compas", "hornero", "destello", "senda", "lino", "juni", "flitz", "sillage",
  "shida", "sandeul", "tanyang", "orkun",
]);

export class RequestError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "RequestError";
    this.status = status;
  }
}

export class ServiceError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 502, code = "live_service_error") {
    super(message);
    this.name = "ServiceError";
    this.status = status;
    this.code = code;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cleanText(value: unknown, field: string, limit: number, fallback = ""): string {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || value.length > limit) {
    throw new RequestError(`'${field}' must be text of at most ${limit} characters.`);
  }
  return value.trim();
}

function isCleanHttpsUrl(url: URL): boolean {
  return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash;
}

function getBaseUrl(value: string | undefined): string {
  if (!value?.trim()) throw new ServiceError("The voice service is not configured.", 503, "missing_base_url");
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new ServiceError("The voice service URL is invalid.", 503, "invalid_base_url");
  }
  if (!isCleanHttpsUrl(url)) {
    throw new ServiceError("The voice service requires a clean HTTPS base URL.", 503, "invalid_base_url");
  }
  let path = url.pathname.replace(/\/+$/, "");
  if (path.endsWith("/openai")) path += "/v1";
  else if (!path.endsWith("/openai/v1")) path += "/openai/v1";
  url.pathname = path;
  return url.toString().replace(/\/$/, "");
}

function getWebiqTool(env: LiveEnv) {
  const apiKey = env.WEBIQ_API_KEY?.trim();
  if (!apiKey) return null;
  const rawUrl = env.WEBIQ_MCP_URL?.trim() || "https://api.microsoft.ai/v3/mcp";
  const parsed = URL.parse(rawUrl);
  if (!parsed || !isCleanHttpsUrl(parsed)) {
    throw new ServiceError("The web search URL is invalid.", 503, "invalid_webiq_url");
  }
  return {
    type: "mcp" as const,
    server_label: "webiq",
    server_description: "Microsoft Web IQ live web search, news, and webpage reading.",
    server_url: rawUrl,
    headers: { "x-apikey": apiKey, "Content-Type": "application/json" },
    require_approval: "never" as const,
  };
}

function localTime(timeZone: string): string {
  const format = (zone: string) => new Intl.DateTimeFormat("en-US", { dateStyle: "full", timeStyle: "short", timeZone: zone }).format(new Date()) + ` (${zone})`;
  try { return format(timeZone || "UTC"); } catch { return format("UTC"); }
}

export function validatePayload(body: unknown) {
  if (!isObject(body)) throw new RequestError("Expected a JSON object.");
  const sdp = body.sdp;
  if (typeof sdp !== "string" || sdp.length > 64000 || !sdp.startsWith("v=0") || !sdp.includes("m=audio")) {
    throw new RequestError("A valid audio SDP offer is required.");
  }

  // Accept either `preset` or legacy `mode` field.
  const rawPreset = body.preset !== undefined ? body.preset : body.mode;
  const preset = (rawPreset === undefined ? "general" : rawPreset) as Preset;
  if (typeof preset !== "string" || !PRESETS.has(preset)) {
    throw new RequestError("Unknown conversation preset.");
  }

  let speechEagerness = body.speechEagerness === undefined ? "auto" : body.speechEagerness;
  if (speechEagerness === "auto") speechEagerness = preset === "general" ? "medium" : "low";
  if (typeof speechEagerness !== "string" || !["low", "medium", "high"].includes(speechEagerness)) {
    throw new RequestError("Unknown speech eagerness.");
  }

  const instructions = cleanText(body.instructions, "instructions", 4000);
  if (body.settings !== undefined && !isObject(body.settings)) {
    throw new RequestError("'settings' must be an object.");
  }

  const settings: PresetSettings = {};
  for (const [key, value] of Object.entries(body.settings ?? {})) {
    if (!SETTING_KEYS.has(key as keyof PresetSettings)) {
      throw new RequestError(`Unknown setting '${key}'.`);
    }
    const typedKey = key as keyof PresetSettings;
    const cleaned = cleanText(value, `settings.${key}`, typedKey === "role" ? 2000 : 100);
    if (PRESET_SETTINGS[preset].has(typedKey)) {
      if (typedKey === "interviewStyle") {
        if (cleaned && cleaned !== "practice" && cleaned !== "simulation") {
          throw new RequestError("Interview style must be 'practice' or 'simulation'.");
        }
        if (cleaned) settings.interviewStyle = cleaned as "practice" | "simulation";
      } else {
        settings[typedKey] = cleaned;
      }
    }
  }
  if (preset === "interview" && !settings.interviewStyle) settings.interviewStyle = "practice";

  let voice = cleanText(body.voice, "voice", 30, "marin");
  if (voice === "auto") {
    const language = preset === "tutor" ? settings.language?.toLowerCase() ?? "" : "";
    voice = Object.keys(TUTOR_VOICES).find(name => TUTOR_VOICES[name].includes(language)) ?? "marin";
  }
  if (!VOICES.has(voice)) throw new RequestError("Unknown assistant voice.");

  const history = body.history === undefined ? [] : body.history;
  if (!Array.isArray(history) || history.length > 24) {
    throw new RequestError("History must contain at most 24 messages.");
  }

  const encoder = new TextEncoder();
  let historyLength = 0;
  let historyBytes = 0;
  const input = history.map((message) => {
    if (!isObject(message) || (message.role !== "user" && message.role !== "assistant")) {
      throw new RequestError("History messages must have a user or assistant role.");
    }
    const content = cleanText(message.text, "history.text", 12000);
    if (!content) throw new RequestError("History messages cannot be empty.");
    historyLength += content.length;
    historyBytes += encoder.encode(content).byteLength;
    return {
      role: message.role,
      content: [{ type: message.role === "user" ? "input_text" : "output_text", text: content }],
    };
  });
  if (historyLength > 12000) throw new RequestError("History exceeds 12000 characters.");
  if (historyBytes > 7600) throw new RequestError("Recent history exceeds 7600 UTF-8 bytes.");

  const now = localTime(cleanText(body.timeZone, "timeZone", 60));

  return { now, sdp, preset, voice, speechEagerness: speechEagerness as ReplyPace, instructions, settings, input };
}

export async function readJsonRequest(request: Request): Promise<unknown> {
  const mediaType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (mediaType !== "application/json") {
    throw new RequestError("Expected application/json.", 415);
  }
  if (Number(request.headers.get("content-length")) > MAX_REQUEST_BYTES) {
    throw new RequestError("Request is too large.", 413);
  }
  const reader = request.body?.getReader();
  if (!reader) throw new RequestError("A request body is required.");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_REQUEST_BYTES) {
        await reader.cancel();
        throw new RequestError("Request is too large.", 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const buffer = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(buffer));
  } catch {
    throw new RequestError("Invalid JSON payload.");
  }
}

export async function createLiveSession({
  payload,
  env,
  signal,
}: {
  payload: unknown;
  env: LiveEnv;
  signal?: AbortSignal;
}): Promise<LiveConnection> {
  const { now, sdp, preset, voice, speechEagerness, instructions, settings, input } = validatePayload(payload);
  const baseUrl = getBaseUrl(env.AZURE_OPENAI_BASE_URL);
  const apiKey = env.AZURE_OPENAI_API_KEY?.trim();
  if (!apiKey) throw new ServiceError("The voice service is not configured.", 503, "missing_gateway_key");

  const webiqTool = getWebiqTool(env);
  const includeInputAudio = env.INCLUDE_INPUT_AUDIO?.trim().toLowerCase() === "true";
  const prompts = buildPrompts(preset, settings, instructions, {
    webSearch: Boolean(webiqTool),
    includeInputAudio,
    replyPace: speechEagerness,
    now,
  });

  const tools: unknown[] = [showCardTool];
  if (webiqTool) tools.push(webiqTool);

  const session = {
    model: env.AZURE_OPENAI_DEPLOYMENT_NAME?.trim() || "gpt-live-1.2",
    instructions: prompts.live,
    audio: { output: { voice } },
    delegation: {
      type: "responses",
      responses: {
        model: env.AZURE_OPENAI_REASONING_DEPLOYMENT_NAME?.trim() || "gpt-6-luna",
        instructions: prompts.backend,
        reasoning: { effort: "low" },
        max_output_tokens: 2048,
        ...(includeInputAudio ? { include_input_audio: true } : {}),
        tools,
        tool_choice: "auto",
        parallel_tool_calls: false,
      },
    },
    ...(input.length ? { input } : {}),
  };

  const timeout = AbortSignal.timeout(24000);
  let response: Response;
  try {
    // Creating a session is billable and not idempotent. Never retry invisibly.
    response = await fetch(`${baseUrl}/live/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "api-key": apiKey },
      body: JSON.stringify({ session, transport: { type: "webrtc", sdp } }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch {
    if (signal?.aborted) throw new ServiceError("Connection cancelled.", 499, "cancelled");
    if (timeout.aborted) throw new ServiceError("The voice service took too long to connect. Try again.", 504, "timeout");
    throw new ServiceError("Could not reach the voice service. Try again.", 502, "network_error");
  }

  if (!response.ok) {
    const status = response.status;
    const detail = await response.json().catch(() => null) as { error?: { code?: unknown; param?: unknown } } | null;
    console.error("Live service rejected the session", { status, code: detail?.error?.code, param: detail?.error?.param });
    if (status === 429) throw new ServiceError("The voice service is busy. Wait a moment and try again.", 429, "rate_limited");
    if (status === 401 || status === 403) {
      throw new ServiceError("The voice service could not authenticate. Check the gateway configuration.", 502, `upstream_${status}`);
    }
    throw new ServiceError("The voice service could not start this session. Check the server configuration or try again.", 502, `upstream_${status}`);
  }

  let result: unknown;
  try {
    result = await response.json();
  } catch {
    throw new ServiceError("The voice service returned an invalid response.", 502, "invalid_response");
  }

  const parsed = result as { session?: { id?: unknown }; transport?: { type?: unknown; sdp?: unknown } };
  if (
    typeof parsed?.session?.id !== "string" || !parsed.session.id ||
    parsed?.transport?.type !== "webrtc" ||
    typeof parsed.transport.sdp !== "string" ||
    !parsed.transport.sdp.startsWith("v=0")
  ) {
    throw new ServiceError("The voice service returned an incomplete connection.", 502, "invalid_response");
  }

  return {
    session: { id: parsed.session.id },
    transport: { type: "webrtc", sdp: parsed.transport.sdp },
  };
}

export function errorResponse(error: unknown): { status: number; body: { error: string } } {
  if (error instanceof RequestError || error instanceof ServiceError) {
    if (error instanceof ServiceError) console.error("Live session failed", { code: error.code, status: error.status });
    return { status: error.status, body: { error: error.message } };
  }
  console.error("Live session failed", { code: "unexpected_error" });
  return { status: 500, body: { error: "An unexpected error prevented the connection." } };
}
