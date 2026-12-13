// Live updates: fills, bin changes, observation updates and Range Cover
// policy changes, found by comparing pool snapshots between polls.
//
//   GET  /events          also a websocket (upgrade the same path), one JSON
//                         event per text message; it only sends
//   GET  /events          a server-sent event stream (text/event-stream)
//   POST /webhooks        register a URL; each event is POSTed to it, signed
//                         with HMAC-SHA256 under a secret returned once
//   DELETE /webhooks/{id}
//
// The watcher polls the chain only while someone is subscribed. Webhooks are
// off unless BINTIDE_WEBHOOKS=on, because the server would POST to any URL it
// is given; registrations live in memory and are lost on restart.

import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { type ServerResponse } from "node:http";
import { type Duplex } from "node:stream";

import { type BinTide, type PoolSnapshot } from "../bintide/sdk.js";

export type BinTideEvent =
  | { type: "fill"; poolId: string; txHash: string; bins: { index: number; base: string; quote: string }[]; activeIndex: number }
  | { type: "bin-change"; poolId: string; txHash: string; bins: { index: number; base: string; quote: string }[] }
  | { type: "observation"; poolId: string; txHash: string; lastUpdate: string }
  | { type: "cover-bought" | "cover-held" | "cover-closed"; poolId: string; policy: string; owner: string; cap: string };

/**
 * The events between two snapshots of one pool. A transaction that takes one
 * asset out of a bin and puts the other in is a fill (a swap); any other
 * change to a bin, or a new bin, is a bin change (a deposit, withdrawal or
 * limit order).
 */
export function diff(before: PoolSnapshot, after: PoolSnapshot): BinTideEvent[] {
  const out: BinTideEvent[] = [];
  const old = new Map(before.bins.map((b) => [b.index, b]));
  const byTx = new Map<string, { fill: boolean; bins: { index: number; base: string; quote: string }[] }>();
  for (const b of after.bins) {
    const o = old.get(b.index);
    if (o && o.txHash === b.txHash) continue;
    const fill = !!o && ((b.base < o.base && b.quote > o.quote) || (b.base > o.base && b.quote < o.quote));
    const g = byTx.get(b.txHash) ?? { fill: false, bins: [] };
    g.fill ||= fill;
    g.bins.push({ index: b.index, base: b.base.toString(), quote: b.quote.toString() });
    byTx.set(b.txHash, g);
  }
  for (const [txHash, g] of byTx) {
    out.push(
      g.fill
        ? { type: "fill", poolId: after.poolId, txHash, bins: g.bins, activeIndex: after.activeIndex }
        : { type: "bin-change", poolId: after.poolId, txHash, bins: g.bins },
    );
  }
  if (after.observation && after.observation.txHash !== before.observation?.txHash) {
    out.push({ type: "observation", poolId: after.poolId, txHash: after.observation.txHash, lastUpdate: after.observation.lastUpdate.toString() });
  }
  const oldPolicies = new Map(before.policies.map((p) => [p.name, p]));
  const newPolicies = new Map(after.policies.map((p) => [p.name, p]));
  for (const p of after.policies) {
    const o = oldPolicies.get(p.name);
    const base = { poolId: after.poolId, policy: p.name, owner: p.owner, cap: p.cap.toString() };
    if (!o) out.push({ type: p.state === "held" ? "cover-held" : "cover-bought", ...base });
    else if (o.state !== p.state && p.state === "held") out.push({ type: "cover-held", ...base });
  }
  for (const o of before.policies) {
    if (!newPolicies.has(o.name)) out.push({ type: "cover-closed", poolId: after.poolId, policy: o.name, owner: o.owner, cap: o.cap.toString() });
  }
  return out;
}

/** The signature a webhook receiver checks: HMAC-SHA256 of the raw body, hex. */
export function sign(secret: string, body: string): string {
  return createHmac("sha256", secret).update(body).digest("hex");
}

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** One unmasked, unfragmented text frame, as a server sends it. */
export function textFrame(text: string): Buffer {
  const data = Buffer.from(text, "utf8");
  const n = data.length;
  let head: Buffer;
  if (n < 126) head = Buffer.from([0x81, n]);
  else if (n < 65_536) head = Buffer.from([0x81, 126, n >> 8, n & 0xff]);
  else {
    head = Buffer.alloc(10);
    head[0] = 0x81;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(n), 2);
  }
  return Buffer.concat([head, data]);
}

type Hook = { id: string; url: string; secret: string };

export class EventHub {
  private streams = new Set<ServerResponse>();
  private sockets = new Set<Duplex>();
  private hooks = new Map<string, Hook>();
  private last = new Map<string, PoolSnapshot>();
  private timer?: NodeJS.Timeout;
  private polling = false;

  constructor(
    private readonly sdk: BinTide,
    private readonly intervalMs = Number(process.env.BINTIDE_EVENTS_INTERVAL_MS ?? 20_000),
    readonly webhooksEnabled = process.env.BINTIDE_WEBHOOKS === "on",
  ) {}

  /** Attach an SSE client. */
  stream(res: ServerResponse) {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "access-control-allow-origin": "*" });
    res.write(": BinTide events. Fills, bin changes, observation updates and cover policy changes.\n\n");
    this.streams.add(res);
    res.on("close", () => {
      this.streams.delete(res);
      this.schedule();
    });
    this.schedule();
  }

  /** Attach a websocket client (RFC 6455), server to client only. */
  socket(socket: Duplex, key: string) {
    const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    this.sockets.add(socket);
    const drop = () => {
      this.sockets.delete(socket);
      socket.destroy();
      this.schedule();
    };
    // Nothing is read from a client but its close (opcode 8).
    socket.on("data", (d: Buffer) => {
      if (((d[0] ?? 0) & 0x0f) === 8) drop();
    });
    socket.on("error", drop);
    socket.on("close", drop);
    this.schedule();
  }

  register(url: string): { id: string; secret: string; header: string } {
    if (!this.webhooksEnabled) throw new Error("webhooks are off: start the server with BINTIDE_WEBHOOKS=on");
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      throw new Error(`not a URL: ${url}`);
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("a webhook URL must be http or https");
    const hook = { id: randomUUID(), url: u.toString(), secret: randomBytes(32).toString("hex") };
    this.hooks.set(hook.id, hook);
    this.schedule();
    return { id: hook.id, secret: hook.secret, header: "x-bintide-signature" };
  }

  unregister(id: string): boolean {
    const had = this.hooks.delete(id);
    this.schedule();
    return had;
  }

  /** Poll only while someone listens. */
  private schedule() {
    const listening = this.streams.size > 0 || this.sockets.size > 0 || this.hooks.size > 0;
    if (listening && !this.timer) {
      this.timer = setInterval(() => void this.poll(), this.intervalMs);
      this.timer.unref();
      void this.poll();
    } else if (!listening && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
      this.last.clear();
    }
  }

  /** One round: snapshot every pool, emit what changed. Exposed for tests. */
  async poll(): Promise<BinTideEvent[]> {
    if (this.polling) return [];
    this.polling = true;
    const all: BinTideEvent[] = [];
    try {
      for (const p of await this.sdk.discoverPools()) {
        try {
          const snap = await this.sdk.snapshot(p.poolId);
          const prev = this.last.get(p.poolId);
          this.last.set(p.poolId, snap);
          if (prev) all.push(...diff(prev, snap));
        } catch {
          // a pool that cannot be read this round is retried next round
        }
      }
      for (const e of all) await this.emit(e);
    } finally {
      this.polling = false;
    }
    return all;
  }

  private async emit(e: BinTideEvent) {
    const body = JSON.stringify(e);
    for (const s of this.streams) s.write(`event: ${e.type}\ndata: ${body}\n\n`);
    for (const s of this.sockets) s.write(textFrame(body));
    await Promise.all(
      [...this.hooks.values()].map((h) =>
        fetch(h.url, {
          method: "POST",
          headers: { "content-type": "application/json", "x-bintide-signature": sign(h.secret, body) },
          body,
          signal: AbortSignal.timeout(10_000),
        }).catch(() => undefined),
      ),
    );
  }
}
