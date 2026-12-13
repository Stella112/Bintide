// `just frontend` / `just api`: start the frontend and the HTTP API against the chain in ../.env (a local devnet
// when INDEXER_URL is set, else Demeter with DEMETER_API_KEY) and the pool
// registry in pools.json (written at deployment). Needs no wallet secret.

import { existsSync, readFileSync } from "node:fs";

import { pythRest } from "../bintide/pyth.js";
import { BinTide, type PoolRecord } from "../bintide/sdk.js";
import { createProvider, loadEnv, resolveNetwork } from "../node.js";
import { createApiServer } from "./server.js";

export const POOLS_FILE = process.env.BINTIDE_POOLS ?? "pools.json";

export function loadPools(path = POOLS_FILE): PoolRecord[] {
  if (!existsSync(path)) return [];
  return JSON.parse(readFileSync(path, "utf8")) as PoolRecord[];
}

async function main() {
  const loaded = loadEnv(undefined, false);
  if (!loaded.ok) {
    console.error(`Missing configuration: ${loaded.missing.join(", ")}`);
    process.exit(1);
  }
  const provider = createProvider(loaded.env.provider);
  const network = await resolveNetwork(loaded.env, provider);
  const pools = loadPools();
  if (pools.length === 0) console.warn(`No pools registered: ${POOLS_FILE} is missing or empty.`);
  const port = Number(process.env.API_PORT ?? 8787);
  // D-54: signing Pyth-priced settlements needs the token, which stays on the server.
  const token = process.env.PYTH_TOKEN?.trim();
  createApiServer(new BinTide({ provider, network, pools, pythUpdate: token ? pythRest(token) : undefined })).listen(port, () => {
    console.log(`BinTide frontend and API on http://localhost:${port} (${pools.length} pool(s); OpenAPI at /openapi.json)`);
  });
}

if (process.argv[1]?.endsWith("main.ts") || process.argv[1]?.endsWith("main.js")) void main();
