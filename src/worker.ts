import { createLiveSession, errorResponse, readJsonRequest, RequestError, type LiveEnv } from "./session.ts";

interface Env extends LiveEnv {
  ASSETS: Fetcher;
}

interface Context {
  exports: { CallLimiter: DurableObjectNamespace };
}

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

const CALLS_PER_MINUTE = 5;

// One per visitor. Cloudflare's rate-limit binding counts per server, so new connections slip past it.
export class CallLimiter {
  ctx: DurableObjectState;
  constructor(ctx: DurableObjectState) { this.ctx = ctx; }

  async fetch(): Promise<Response> {
    const { storage } = this.ctx;
    const count = await storage.get<number>("count") ?? 0;
    if (count >= CALLS_PER_MINUTE) return new Response(null, { status: 429 });
    if (!count) await storage.setAlarm(Date.now() + 60_000);
    await storage.put("count", count + 1);
    return new Response(null, { status: 204 });
  }

  alarm() { return this.ctx.storage.deleteAll(); }
}

export default {
  async fetch(request: Request, env: Env, ctx: Context): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/connect") {
      const headers = { ...corsHeaders, "Cache-Control": "no-store" };
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
      if (request.method !== "POST") {
        return Response.json({ error: "Use POST to start a conversation." }, {
          status: 405, headers: { ...headers, Allow: "POST, OPTIONS" },
        });
      }
      try {
        const visitor = request.headers.get("CF-Connecting-IP") ?? "unknown";
        const { ok } = await ctx.exports.CallLimiter.getByName(visitor).fetch(request.url);
        if (!ok) throw new RequestError("Too many calls started. Wait a minute and try again.", 429);
        const payload = await readJsonRequest(request);
        const connection = await createLiveSession({ payload, env, signal: request.signal });
        return Response.json(connection, { status: 201, headers });
      } catch (error) {
        const result = errorResponse(error);
        return Response.json(result.body, { status: result.status, headers });
      }
    }
    if (url.pathname === "/ended" && request.method === "POST") {
      try {
        const visitor = request.headers.get("CF-Connecting-IP") ?? "unknown";
        const { ok } = await ctx.exports.CallLimiter.getByName(`ended ${visitor}`).fetch(request.url);
        if (!ok) return new Response(null, { status: 429 });
        const report = await readJsonRequest(request) as Record<string, unknown> | null;
        const fields = ["session", "reason", "code", "filtered", "connection", "seconds", "restored"];
        console.log("Call ended", Object.fromEntries(fields.map(key => [key, String(report?.[key] ?? "").slice(0, 200)])));
        return new Response(null, { status: 204 });
      } catch (error) {
        return new Response(null, { status: errorResponse(error).status });
      }
    }
    return env.ASSETS.fetch(request);
  },
};
