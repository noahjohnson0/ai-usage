// Live AI-usage counter for nanlives.com.
//
//   POST /update   (Authorization: Bearer WRITE_TOKEN) body: { headline, agents, machine, samples: [{ t, tok, agents }] }
//   GET  /         latest headline as JSON
//   GET  /ws       WebSocket: sends the latest headline on connect and on every update
//
// One Durable Object holds the latest measured headline and fans updates out to
// every connected browser, with a per-minute history of the last hour (2026
// total at the end of each minute and the most agents seen in it) for the
// header sparkline. Measured numbers only: the daemon on the machine that
// runs the agents sends totals it read from local logs; nothing here projects.
const clampAgents = (a) => (Number.isFinite(a) ? Math.max(0, Math.min(999, Math.round(a))) : 0);

const ORIGINS = ["https://nanlives.com", "https://www.nanlives.com"];

function cors(req) {
  const o = req.headers.get("Origin") || "";
  const ok = ORIGINS.includes(o) || /^http:\/\/localhost:\d+$/.test(o);
  return ok ? { "Access-Control-Allow-Origin": o, Vary: "Origin" } : {};
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") {
      return new Response(null, { headers: { ...cors(req), "Access-Control-Allow-Methods": "GET", "Access-Control-Max-Age": "86400" } });
    }
    if (url.pathname === "/update" && req.method === "POST") {
      const auth = req.headers.get("Authorization") || "";
      if (!env.WRITE_TOKEN || auth !== `Bearer ${env.WRITE_TOKEN}`) return new Response("unauthorized", { status: 401 });
    } else if (!(req.method === "GET" && (url.pathname === "/" || url.pathname === "/ws"))) {
      return new Response("not found", { status: 404 });
    }
    const stub = env.COUNTER.get(env.COUNTER.idFromName("live-v2"));
    const res = await stub.fetch(req);
    if (url.pathname === "/ws") return res;
    const h = new Headers(res.headers);
    for (const [k, v] of Object.entries(cors(req))) h.set(k, v);
    return new Response(res.body, { status: res.status, headers: h });
  },
};

export class Counter {
  constructor(ctx) {
    this.ctx = ctx;
  }

  async latest() {
    return (await this.ctx.storage.get("latest")) || null;
  }

  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/ws") {
      if (req.headers.get("Upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server);
      const cur = await this.latest();
      if (cur) server.send(JSON.stringify(cur));
      return new Response(null, { status: 101, webSocket: client });
    }
    if (url.pathname === "/update") {
      let body;
      try {
        body = await req.json();
      } catch {
        return new Response("bad json", { status: 400 });
      }
      const h = body?.headline;
      if (!h || !Number.isFinite(h.tokens2026) || h.tokens2026 < 0) return new Response("bad headline", { status: 400 });
      const prev = await this.latest();
      // The 2026 total never goes down; a reader restart that re-counts slightly
      // lower is held at the previous value until real usage passes it.
      const floor = prev?.tokens2026 || 0;
      const tokens2026 = Math.max(h.tokens2026, floor);
      const agents = clampAgents(body.agents);
      // The daemon samples every few seconds and posts the samples in one batch
      // every 30 s, so this object sleeps between posts instead of staying awake
      // all day (the free tier caps Durable Object duration). Browsers replay a
      // batch at its own pace, so the count still moves every few seconds.
      const now = Date.now();
      let samples = [];
      let hi = floor;
      for (const s of Array.isArray(body.samples) ? body.samples.slice(-200) : []) {
        if (!Number.isFinite(s?.t) || !Number.isFinite(s?.tok) || s.t > now + 60000 || s.t < now - 3600000) continue;
        hi = Math.max(hi, s.tok);
        samples.push({ t: Math.round(s.t), tok: hi, agents: clampAgents(s.agents) });
      }
      samples.sort((a, b) => a.t - b.t);
      if (!samples.length || samples[samples.length - 1].tok !== tokens2026) samples.push({ t: now, tok: tokens2026, agents });
      const minute = Math.floor(now / 60000);
      const history = (prev?.history || []).filter((e) => e.m > minute - 60);
      for (const s of samples) {
        const m = Math.floor(s.t / 60000);
        const last = history[history.length - 1];
        if (last && last.m === m) {
          last.tok = Math.max(last.tok, s.tok);
          last.agents = Math.max(last.agents, s.agents);
        } else if (!last || m > last.m) history.push({ m, tok: s.tok, agents: s.agents });
      }
      const cur = {
        tokens2026,
        agents,
        history,
        tokensMonth: Math.max(0, Math.round(h.tokensMonth || 0)),
        totalTokens: Math.max(h.totalTokens || 0, tokens2026),
        machine: String(body.machine || "").slice(0, 40),
        measuredAt: new Date().toISOString(),
      };
      await this.ctx.storage.put("latest", cur);
      const msg = JSON.stringify({ ...cur, samples });
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.send(msg);
        } catch {
          /* closed */
        }
      }
      return Response.json({ ok: true, listeners: this.ctx.getWebSockets().length });
    }
    const cur = await this.latest();
    return Response.json(cur || {}, { headers: { "Cache-Control": "no-store" } });
  }

  webSocketMessage() {}
  webSocketClose(ws, code) {
    try {
      ws.close(code, "bye");
    } catch {
      /* already closed */
    }
  }
}
