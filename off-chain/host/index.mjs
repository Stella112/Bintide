// The hosted app: the same HTTP server as `just frontend`, run as one Vercel
// function. It needs DEMETER_API_KEY in the host's environment and nothing
// else; it holds no wallet and signs nothing. Assembled by
// scripts/prepare-host.mjs.

import { createApiServer } from "../dist/api/server.js";
import { loadPools } from "../dist/api/main.js";
import { BinTide } from "../dist/bintide/sdk.js";
import { createProvider, loadEnv, resolveNetwork } from "../dist/node.js";

process.env.CARDANO_NETWORK ??= "preprod";

async function start() {
  const loaded = loadEnv(undefined, false);
  if (!loaded.ok) throw new Error(`Missing configuration: ${loaded.missing.join(", ")}`);
  const provider = createProvider(loaded.env.provider);
  const network = await resolveNetwork(loaded.env, provider);
  return createApiServer(new BinTide({ provider, network, pools: loadPools("pools.json") }));
}

let server;

export default async function handler(req, res) {
  // A function cannot hold a live stream open, so the hosted app has no /events.
  if (req.url.startsWith("/events")) {
    res.writeHead(404, { "content-type": "application/json" });
    return res.end('{"error":"live events are not available on the hosted app"}');
  }
  try {
    server ??= start();
    const app = await server;
    const done = new Promise((resolve) => res.on("close", resolve));
    app.emit("request", req, res);
    await done;
  } catch (e) {
    server = undefined;
    console.error(e?.message);
    res.writeHead(503, { "content-type": "application/json" });
    res.end('{"error":"the app could not start: check the server configuration"}');
  }
}
