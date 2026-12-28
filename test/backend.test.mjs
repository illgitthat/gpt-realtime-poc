import assert from "node:assert/strict";
import { test } from "node:test";
import worker, { CallLimiter } from "../src/worker.ts";
import { createLiveSession, readJsonRequest } from "../src/session.ts";

const env = {
  AZURE_OPENAI_BASE_URL: "https://gateway.example/voice/openai/v1/",
  AZURE_OPENAI_API_KEY: "test-gateway-key",
  ASSETS: { fetch: async () => new Response("asset-ok") },
};
const sdp = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
// Runs the real limiter on in-memory storage; expire() fires every alarm.
function limiterContext() {
  const limiters = new Map();
  const getByName = name => {
    if (!limiters.has(name)) {
      const data = new Map();
      limiters.set(name, new CallLimiter({ storage: {
        get: async key => data.get(key), put: async (key, value) => { data.set(key, value); },
        setAlarm: async () => {}, deleteAll: async () => data.clear(),
      } }));
    }
    return limiters.get(name);
  };
  return { exports: { CallLimiter: { getByName } }, expire: () => Promise.all([...limiters.values()].map(limiter => limiter.alarm())) };
}
const answer = { session: { id: "live_test" }, transport: { type: "webrtc", sdp } };

test("Live negotiation calls APIM once, keeps credentials server-side, and restores native-script history", async t => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push({ url, init, body: JSON.parse(init.body) });
    return Response.json({ ...answer, internal: "must not leak" }, { status: 201 });
  });
  const result = await createLiveSession({
    env,
    payload: {
      sdp,
      history: [{ role: "user", text: "你好，练习中文。" }, { role: "assistant", text: "好的。" }],
    },
  });
  assert.deepEqual(result, answer);
  assert.equal(requests.length, 1);
  const req = requests[0];
  assert.equal(req.url, "https://gateway.example/voice/openai/v1/live/sessions");
  assert.equal(req.init.headers["api-key"], "test-gateway-key");
  assert.equal(req.body.session.model, "gpt-live-1.2");
  assert.equal(req.body.session.audio.output.voice, "marin");
  assert.equal(req.body.session.delegation.responses.model, "gpt-6-luna");
  assert.deepEqual(req.body.session.delegation.responses.tools.map(tool => tool.name), ["show_card"]);
  assert.deepEqual(req.body.session.input, [
    { role: "user", content: [{ type: "input_text", text: "你好，练习中文。" }] },
    { role: "assistant", content: [{ type: "output_text", text: "好的。" }] },
  ]);
  assert.equal(JSON.stringify(result).includes("test-gateway-key"), false);
});

test("auto voice matches supported tutor languages and reply pace adapts to presets", async t => {
  let session;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    session = JSON.parse(init.body).session;
    return Response.json(answer);
  });
  for (const [preset, language, requested, expectedVoice, patient] of [
    ["general", "Spanish", "auto", "marin", false],
    ["tutor", "Chinese", "auto", "bailin", true],
    ["tutor", "Español", "auto", "luciernaga", true],
    ["tutor", "ja", "auto", "harema", true],
    ["tutor", "Swedish", "auto", "marin", true],
    ["interview", "", "pearl", "pearl", true],
  ]) {
    await createLiveSession({ env, payload: { sdp, preset, voice: requested, settings: { language } } });
    assert.equal(session.audio.output.voice, expectedVoice);
    assert.equal(/Treat pauses as thinking/.test(session.instructions), patient);
    // The Azure gateway rejects the whole session when this parameter is present.
    assert.equal("speech_eagerness" in session, false);
  }
});

test("WebIQ MCP and optional INCLUDE_INPUT_AUDIO attach cleanly when configured", async t => {
  let session;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    session = JSON.parse(init.body).session;
    return Response.json(answer);
  });
  const result = await createLiveSession({
    env: {
      ...env,
      WEBIQ_API_KEY: "secret-webiq-token",
      WEBIQ_MCP_URL: "https://api.microsoft.ai/v3/mcp",
      INCLUDE_INPUT_AUDIO: "true",
      AZURE_OPENAI_REASONING_DEPLOYMENT_NAME: "gpt-6.3-astra",
    },
    payload: { sdp, preset: "tutor", settings: { language: "French" } },
  });
  assert.equal(JSON.stringify(result).includes("secret-webiq-token"), false);
  assert.equal(session.delegation.responses.include_input_audio, true);
  assert.equal(session.delegation.responses.model, "gpt-6.3-astra");
  assert.equal(session.delegation.responses.tools.length, 2);
  assert.equal(session.delegation.responses.tools[0].name, "show_card");
  assert.deepEqual(session.delegation.responses.tools[1], {
    type: "mcp",
    server_label: "webiq",
    server_description: "Microsoft Web IQ live web search, news, and webpage reading.",
    server_url: "https://api.microsoft.ai/v3/mcp",
    headers: { "x-apikey": "secret-webiq-token", "Content-Type": "application/json" },
    require_approval: "never",
  });
  assert.match(session.delegation.responses.instructions, /WebIQ/);
  assert.match(session.delegation.responses.instructions, /Caller audio is attached/);
});

test("Worker enforces method, content-type, payload validation, and upstream error redaction", async t => {
  const get = await worker.fetch(new Request("https://voice.example/connect", { method: "GET" }), env, limiterContext());
  assert.equal(get.status, 405);

  const wrongType = await worker.fetch(new Request("https://voice.example/connect", {
    method: "POST", headers: { "Content-Type": "application/json-patch+json" }, body: JSON.stringify({ sdp }),
  }), env, limiterContext());
  assert.equal(wrongType.status, 415);

  const badPreset = await worker.fetch(new Request("https://voice.example/connect", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sdp, preset: null }),
  }), env, limiterContext());
  assert.equal(badPreset.status, 400);

  t.mock.method(globalThis, "fetch", async () => new Response("internal secret stacktrace", { status: 500 }));
  const upstreamFail = await worker.fetch(new Request("https://voice.example/connect", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sdp }),
  }), env, limiterContext());
  assert.equal(upstreamFail.status, 502);
  const text = await upstreamFail.text();
  assert.equal(text.includes("internal secret stacktrace"), false);

  const asset = await worker.fetch(new Request("https://voice.example/"), env);
  assert.equal(await asset.text(), "asset-ok");
});

test("a visitor's sixth call in a minute is refused before a billable session is created", async t => {
  const upstream = t.mock.method(globalThis, "fetch", async () => Response.json(answer));
  const ctx = limiterContext();
  const connect = async ip => (await worker.fetch(new Request("https://voice.example/connect", {
    method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip }, body: JSON.stringify({ sdp }),
  }), env, ctx)).status;
  for (let i = 0; i < 5; i++) assert.equal(await connect("203.0.113.1"), 201);
  assert.equal(await connect("203.0.113.1"), 429);
  assert.equal(upstream.mock.callCount(), 5);
  assert.equal(await connect("203.0.113.2"), 201);
  await ctx.expire();
  assert.equal(await connect("203.0.113.1"), 201);
});

test("a call-ended report logs only short, known fields and is limited per visitor", async t => {
  const log = t.mock.method(console, "log", () => {});
  const ctx = limiterContext();
  const report = async () => (await worker.fetch(new Request("https://voice.example/ended", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason: "x".repeat(5000), transcript: "private words" }),
  }), env, ctx)).status;
  for (let i = 0; i < 5; i++) assert.equal(await report(), 204);
  assert.equal(await report(), 429);
  assert.equal(log.mock.callCount(), 5);
  const logged = JSON.stringify(log.mock.calls[0].arguments);
  assert.ok(logged.length < 500);
  assert.equal(logged.includes("private words"), false);
});

test("readJsonRequest enforces strict size limit on streamed bodies", async () => {
  const big = JSON.stringify({ sdp, instructions: "x".repeat(132000) });
  await assert.rejects(
    readJsonRequest(new Request("https://voice.example/connect", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: big,
    })),
    error => error.status === 413,
  );
});

test("the assistant is told the caller's local date, falling back to UTC for unknown zones", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-27T02:30:00Z") });
  let session;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    session = JSON.parse(init.body).session;
    return Response.json(answer);
  });
  for (const [timeZone, day] of [["America/New_York", "December 26, 2026"], ["Not/AZone", "December 27, 2026"], [undefined, "December 27, 2026"]]) {
    await createLiveSession({ env, payload: { sdp, timeZone } });
    assert.ok(session.instructions.includes(day));
    assert.ok(session.delegation.responses.instructions.includes(day));
  }
});
