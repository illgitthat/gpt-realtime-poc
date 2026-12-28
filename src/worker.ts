import { createLiveSession, errorResponse, readJsonRequest, RequestError, type LiveEnv } from "./session.ts";

interface Env extends LiveEnv {
  ASSETS: Fetcher;
  CONNECT_LIMIT: RateLimit;
}

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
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
        const { success } = await env.CONNECT_LIMIT.limit({ key: request.headers.get("CF-Connecting-IP") ?? "unknown" });
        if (!success) throw new RequestError("Too many calls started. Wait a minute and try again.", 429);
        const payload = await readJsonRequest(request);
        const connection = await createLiveSession({ payload, env, signal: request.signal });
        return Response.json(connection, { status: 201, headers });
      } catch (error) {
        const result = errorResponse(error);
        return Response.json(result.body, { status: result.status, headers });
      }
    }
    return env.ASSETS.fetch(request);
  },
};
