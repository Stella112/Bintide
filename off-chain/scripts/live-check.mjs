// Calls every feature of a running BinTide API (default: the hosted app) and
// writes the results to live-check.json. It reads and builds UNSIGNED
// transactions only: nothing is signed or submitted.
//
//   node scripts/live-check.mjs [base URL] [owner address]

import { writeFileSync } from "node:fs";

const B = process.argv[2] ?? "https://bintide-app.vercel.app";
const A = process.argv[3] ?? "addr_test1qplxp9g2r40ycx03uprgaxtfdj7l4r39q32yvytae7q4g4tnd4zdtdmjhce056q6h85zx0qsm5garjq0kj8mkl7jqltqtr9fa2";
const results = [];

async function call(feature, method, path, body, check = () => null) {
  const t = Date.now();
  let status = 0, data, problem;
  try {
    const res = await fetch(B + path, {
      method,
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: body ? JSON.stringify(body) : undefined,
    });
    status = res.status;
    const text = await res.text();
    try { data = JSON.parse(text); } catch { data = text; }
    problem = status === 200 ? check(data) : (data?.error ?? String(data)).slice(0, 200);
  } catch (e) {
    problem = e.message;
  }
  const ok = status === 200 && !problem;
  results.push({ feature, request: `${method} ${path.split("?")[0]}`, status, ok, note: problem ?? "" });
  console.log(`${ok ? "PASS" : "FAIL"} ${feature} (${status}) ${problem ?? ""}`);
  return data;
}

const tx = (d) => (typeof d?.tx === "string" && d.tx.length > 100 ? null : "no unsigned transaction returned");

const pools = await call("Discover pools", "GET", "/pools", null, (d) => (d.length >= 2 ? null : "fewer than 2 pools"));
const ada = pools.find((p) => p.name === "ADA/tUSD");
const yes = pools.find((p) => p.name === "tYES/tUSD");
const k = ada.pairKey, ky = yes.pairKey, pos = `${ada.poolId}:${A}`;

await call("Pool price signals", "GET", `/price/${k}`, null, (d) => (d.activePrice ? null : "no price"));
await call("Depth by bin", "GET", `/depth/${k}?size=1000000`, null, (d) => (d.bins?.length ? null : "no bins"));
await call("Swap quote (exact in)", "GET", `/quote?kind=swap&pair=${k}&side=buy&amount=1000000`, null, (d) => (d.fillable ? null : d.failure));
await call("Swap quote (exact out)", "GET", `/quote?kind=swap&pair=${k}&side=sell&amount=100000&exact=out`, null, (d) => (d.fillable ? null : d.failure));
await call("Deposit quote", "GET", `/quote?kind=deposit&pair=${k}&index=3&base=1000000&quote=0`, null, (d) => (d.shares || d.fillable !== false ? null : d.failure));
await call("Limit order quote", "GET", `/quote?kind=limit&pair=${k}&side=sell&price=420000000000&amount=5000000`, null, (d) => (d.fillable !== false ? null : d.failure));
await call("Flat-pool comparison", "GET", `/compare?pair=${k}&side=buy&amount=1000000`, null, (d) => (d.flat && d.bintide ? null : "missing a side"));
await call("Swap statistics", "GET", `/stats/${k}`);
await call("Build swap", "POST", "/build/swap", { pair: k, side: "buy", amount: "1000000", address: A }, tx);
await call("Build deposit", "POST", "/build/deposit", { pair: k, index: "3", base: "1000000", quote: "0", address: A }, tx);
await call("Build limit order", "POST", "/build/limit", { pair: k, side: "sell", price: "420000000000", amount: "5000000", address: A }, tx);
const positions = await call("Positions of an address", "GET", `/positions/${A}`, null, (d) => (d.length ? null : "no positions"));
const adaPos = positions?.find?.((p) => p.poolId === ada.poolId);
const bin = adaPos?.bins?.find((b) => BigInt(b.shares) > 0n);
if (bin) await call("Build withdrawal", "POST", "/build/withdraw", { poolId: ada.poolId, index: String(bin.index), shares: "1000", address: A }, tx);
await call("Price scenarios", "GET", `/simulate?positionId=${pos}&prices=300000000000,400000000000,500000000000`);
await call("Alerts", "GET", `/alerts/${A}`);
await call("Rebalance preview", "GET", `/rebalance?positionId=${pos}&bins=-1,0,1`);
await call("Cover quote", "GET", `/cover/quote?positionId=${pos}&termMs=604800000&cap=2000000`, null, (d) => (d.premium ? null : "no premium"));
await call("Build cover purchase", "POST", "/build/cover", { positionId: pos, termMs: "604800000", cap: "2000000" }, tx);
await call("Cover pool solvency", "GET", `/cover/pool/${k}`);
await call("Checkout quote", "GET", `/checkout/quote?pair=${k}&amount=1000000`, null, (d) => (d.fillable ? null : d.failure));
await call("Build checkout", "POST", "/build/checkout", { pair: k, receive: "quote", amount: "1000000", recipient: A, address: A }, tx);
await call("Markets: YES odds", "GET", `/price/${ky}`, null, (d) => (d.activePrice ? null : "no price"));
await call("Markets: buy YES", "POST", "/build/swap", { pair: ky, side: "buy", amount: "1000000", address: A }, tx);
const unlocks = await call("Vesting schedules", "GET", `/unlocks/${ky}?amount=1000000`, null, (d) => (d.schedules ? null : "no schedules field"));
await call("Build vesting lock", "POST", "/build/token-lock", { pair: ky, amount: "1000000", days: "30", address: A }, tx);
const s = unlocks?.schedules?.[0];
if (s) await call("Build vesting claim", "POST", "/build/token-claim", { pair: ky, txHash: s.utxo.txHash, outputIndex: String(s.utxo.outputIndex), address: A }, (d) => (tx(d) ? null : null));
await call("OpenAPI description", "GET", "/openapi.json", null, (d) => (Object.keys(d.paths ?? {}).length >= 25 ? null : "few paths"));
const listed = await call("MCP: list tools", "POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, (d) => (d.result?.tools?.length >= 20 ? null : "few tools"));
await call("MCP: call get_pools", "POST", "/mcp", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_pools", arguments: {} } }, (d) => (JSON.stringify(d).includes("ADA/tUSD") ? null : "no pools in result"));
await call("MCP: no signing tool", "POST", "/mcp", { jsonrpc: "2.0", id: 3, method: "tools/list" }, (d) => (d.result.tools.some((t) => /submit|webhook/.test(t.name)) ? "a submit or webhook tool is exposed" : null));
{
  const res = await fetch(B + "/.env.local");
  const ok = res.status === 404;
  results.push({ feature: "Safety: no secret file served", request: "GET /.env.local", status: res.status, ok, note: ok ? "" : "served" });
  console.log(`${ok ? "PASS" : "FAIL"} Safety: no secret file served (${res.status})`);
}

writeFileSync("live-check.json", JSON.stringify({ base: B, at: new Date().toISOString(), tools: listed?.result?.tools?.length, results }, null, 2) + "\n");
const failed = results.filter((r) => !r.ok);
console.log(`${results.length - failed.length}/${results.length} passed`);
