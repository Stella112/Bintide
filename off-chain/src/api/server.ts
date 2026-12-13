// The BinTide HTTP API server (Node only): serves the route table in
// ./routes.ts over node:http, plus GET /openapi.json. CORS is open so a
// browser frontend on another port can call it; it holds no keys and only
// reads the chain and builds unsigned transactions.

import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { type BinTide } from "../bintide/sdk.js";
import { EventHub } from "./events.js";
import { handleMcp } from "./mcp.js";
import { openapi } from "./openapi.js";
import { BadRequest, match, toJson } from "./routes.js";

async function readBody(req: IncomingMessage): Promise<Record<string, string>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  if (chunks.length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new BadRequest("the body is not JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new BadRequest("the body must be a JSON object");
  return Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, String(v)]));
}

/**
 * Takes secrets out of anything sent to a client. Demeter's key is part of the
 * hostname, so a provider error that quotes the URL would otherwise reveal it.
 */
export function redact(text: string, secrets: (string | undefined)[] = [process.env.DEMETER_API_KEY, process.env.PYTH_TOKEN]): string {
  let out = text.replace(/[A-Za-z0-9_-]+(\.cardano-[a-z]+\.blockfrost-m1\.demeter\.run)/g, "***$1");
  for (const secret of secrets) {
    const value = secret?.trim();
    if (value && value.length >= 8) out = out.split(value).join("***");
  }
  return out;
}

/** The frontend's files (off-chain/web), served as they are: no build step. */
export const WEB_DIR = fileURLToPath(new URL("../../web", import.meta.url));
const WEB_FILES: Record<string, [string, string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
};

/**
 * A simple per-address request limit for a public host (BINTIDE_RATE_LIMIT
 * requests per minute; off when unset). It protects the indexer key's quota;
 * on a serverless host each instance counts on its own.
 */
export function rateLimiter(perMinute = Number(process.env.BINTIDE_RATE_LIMIT ?? 0)) {
  const seen = new Map<string, { start: number; n: number }>();
  return (who: string, now = Date.now()): boolean => {
    if (!perMinute) return true;
    const e = seen.get(who);
    if (!e || now - e.start >= 60_000) {
      if (seen.size > 10_000) seen.clear();
      seen.set(who, { start: now, n: 1 });
      return true;
    }
    return ++e.n <= perMinute;
  };
}

export function createApiServer(sdk: BinTide, options: { webDir?: string | null; events?: EventHub } = {}): Server {
  const webDir = options.webDir === undefined ? WEB_DIR : options.webDir;
  const events = options.events ?? new EventHub(sdk);
  const allow = rateLimiter();
  const server = createServer(async (req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, {
        "content-type": "application/json",
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "content-type",
        "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
      });
      res.end(redact(toJson(body)));
    };
    try {
      if (req.method === "OPTIONS") return send(204, {});
      const who = String(req.headers["x-forwarded-for"] ?? req.socket.remoteAddress ?? "").split(",")[0]!.trim();
      if (!allow(who)) return send(429, { error: "too many requests: try again in a minute" });
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "GET" && url.pathname === "/openapi.json") return send(200, openapi());
      if (url.pathname === "/mcp") {
        if (req.method !== "POST") return send(405, { error: "MCP clients send POST to /mcp" });
        return await handleMcp(sdk, events, redact, req, res);
      }
      const file = WEB_FILES[url.pathname];
      if (req.method === "GET" && file && webDir) {
        // Only these fixed files: no path from the request reaches the file system.
        res.writeHead(200, { "content-type": file[1], "cache-control": "no-cache" });
        return res.end(readFileSync(join(webDir, file[0])));
      }
      const found = match(req.method ?? "GET", url.pathname);
      if (!found) return send(404, { error: `no route ${req.method} ${url.pathname}` });
      if (found.route.stream) return events.stream(res);
      const input: Record<string, string> = {
        ...Object.fromEntries(url.searchParams),
        ...(req.method === "POST" ? await readBody(req) : {}),
        ...found.params,
      };
      send(200, await found.route.handler(sdk, input, { events }));
    } catch (e) {
      if (e instanceof BadRequest) return send(e.status, { error: e.message });
      send(500, { error: (e as Error)?.message ?? String(e) });
    }
  });
  // The same events as GET /events, over a websocket.
  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (new URL(req.url ?? "/", "http://localhost").pathname !== "/events" || typeof key !== "string") return socket.destroy();
    events.socket(socket, key);
  });
  return server;
}
