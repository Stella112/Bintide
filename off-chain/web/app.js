// BinTide frontend. Plain browser JavaScript, no build step: it calls the
// BinTide HTTP API on the same origin, and a CIP-30 browser wallet signs. The
// server builds unsigned transactions and never sees a key.
"use strict";

const SCALE = 10n ** 12n;
const DECIMALS = 6; // lovelace and the demo's TESTNET FIXTURE tokens

const state = { pools: [], pool: null, wallet: null, address: null, fixtures: {} };
const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// ---------------------------------------------------------------- numbers

/** "12.5" -> 12500000n (6 decimals). */
function toUnits(text, decimals = DECIMALS) {
  const t = String(text ?? "").trim();
  if (t === "") return 0n;
  if (!/^\d*(\.\d*)?$/.test(t)) throw new Error(`"${t}" is not a number`);
  const [w, f = ""] = t.split(".");
  if (f.length > decimals) throw new Error(`"${t}" has more than ${decimals} decimals`);
  return BigInt(w || "0") * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
}

/** 12500000n -> "12.5". */
function fmt(units, decimals = DECIMALS) {
  const v = BigInt(units);
  const neg = v < 0n;
  const a = neg ? -v : v;
  const d = 10n ** BigInt(decimals);
  const frac = (a % d).toString().padStart(decimals, "0").replace(/0+$/, "");
  return (neg ? "-" : "") + (a / d).toLocaleString("en-US") + (frac ? "." + frac : "");
}

/** A price scaled by 10^12 -> a decimal string. */
const fmtPrice = (p) => fmt(BigInt(p), 12).replace(/(\.\d{6})\d+$/, "$1");
/** A decimal price -> scaled by 10^12. */
const toPrice = (text) => toUnits(text, 12);

function assetLabel(a) {
  if (!a || a.policy === "") return "ADA";
  let name = "";
  try {
    name = decodeURIComponent(a.name.replace(/../g, "%$&"));
  } catch {
    name = a.name.slice(0, 8);
  }
  return name || a.policy.slice(0, 8);
}
const unitOf = (a) => (a.policy === "" ? "lovelace" : a.policy + a.name);
const fixtureBadge = (a) => (state.fixtures[unitOf(a)] ? ' <span class="badge">TESTNET FIXTURE</span>' : "");
const baseL = () => assetLabel(state.pool.pair.base);
const quoteL = () => assetLabel(state.pool.pair.quote);

// -------------------------------------------------------------------- api

async function api(path, body) {
  const res = await fetch(path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `${res.status} ${res.statusText}`);
  return data;
}

function status(msg, kind = "") {
  const el = $("#status");
  el.className = "status " + kind;
  el.innerHTML = msg;
}
const fail = (e) => status(esc(e.message || e), "error");

// ----------------------------------------------------------------- wallet

function listWallets() {
  const sel = $("#wallet-list");
  const found = Object.entries(window.cardano || {}).filter(([, w]) => w && typeof w.enable === "function");
  sel.innerHTML = found.length ? found.map(([k, w]) => `<option value="${esc(k)}">${esc(w.name || k)}</option>`).join("") : "<option>No CIP-30 wallet found</option>";
  $("#connect").disabled = found.length === 0;
}

async function connect() {
  try {
    const key = $("#wallet-list").value;
    state.wallet = await window.cardano[key].enable();
    const net = await state.wallet.getNetworkId();
    if (net !== 0) throw new Error("this wallet is on mainnet: switch it to a test network (BinTide runs on preprod only)");
    state.address = await state.wallet.getChangeAddress(); // hex bytes; the API converts
    $("#wallet-addr").textContent = "connected " + state.address.slice(0, 10) + "…";
    status("Wallet connected.", "ok");
    await loadPosition();
  } catch (e) {
    fail(e);
  }
}

function needWallet() {
  if (!state.wallet) throw new Error("connect a wallet first");
}

/** Sign a built transaction in the wallet, submit it through the API. */
async function signAndSubmit(built, what) {
  needWallet();
  status(`Sign the ${esc(what)} in your wallet…`);
  const witness = await state.wallet.signTx(built.tx, true);
  const { txHash } = await api("/submit", { tx: built.tx, witness });
  status(`${esc(what)} submitted: <span class="mono">${esc(txHash)}</span>. It lands in the next block or two; refresh then.`, "ok");
  return txHash;
}

// ------------------------------------------------------------------ pools

async function loadPools() {
  state.pools = await api("/pools");
  const sel = $("#pool");
  sel.innerHTML = state.pools.map((p, i) => `<option value="${i}">${esc(p.name)}</option>`).join("");
  if (!state.pools.length) {
    status("No pools found: the API's pools.json is empty, or its pools are not on this chain.", "error");
    return;
  }
  selectPool(0);
}

function selectPool(i) {
  state.pool = state.pools[i];
  state.fixtures = state.pool.fixtures || {};
  const labels = Object.keys(state.fixtures).map((u) => assetLabel({ policy: u.slice(0, 56), name: u.slice(56) }));
  $("#fixture-assets").textContent = labels.length ? labels.join(", ") : "Test tokens";
  void refresh();
}

async function refresh() {
  try {
    await Promise.all([loadPrice(), loadDepth(), loadSolvency(), loadStats(), state.address ? loadPosition() : null]);
  } catch (e) {
    fail(e);
  }
}

async function loadPrice() {
  const p = await api(`/price/${state.pool.pairKey}`);
  const unit = `${quoteL()} per ${baseL()}`;
  $("#p-active").textContent = fmtPrice(p.activePrice);
  $("#p-active-sub").textContent = `${unit} · bin ${p.activeIndex}`;
  if (p.observation) {
    const o = p.observation;
    $("#p-obs").textContent = fmtPrice(o.lastPrice);
    $("#p-obs-sub").innerHTML =
      `${unit} · updated ${Math.round(o.ageMs / 60000)} min ago` +
      (o.stale ? ' · <strong class="error">stale</strong>' : "") +
      `<br>depth ±${(o.nearUpBps / 100).toFixed(1)}%: ${fmt(o.askNear)} ${esc(baseL())} / ${fmt(o.bidNear)} ${esc(quoteL())}` +
      `<br>depth ±${(o.farUpBps / 100).toFixed(1)}%: ${fmt(o.askFar)} ${esc(baseL())} / ${fmt(o.bidFar)} ${esc(quoteL())}`;
  } else {
    $("#p-obs").textContent = "none";
    $("#p-obs-sub").textContent = "this pool has no price observation";
  }
  if (p.external) {
    $("#p-ext").textContent = fmtPrice(p.external.price);
    $("#p-ext-sub").innerHTML = `${unit} · ${p.external.label === "PYTH" ? "Pyth, " : "TESTNET FIXTURE, "}signed ${Math.round(p.external.ageMs / 60000)} min ago · ${(p.external.divergenceBps / 100).toFixed(2)}% from the pool's observation`;
  } else {
    $("#p-ext").textContent = "none";
    $("#p-ext-sub").textContent = "no fixture price published for this pool";
  }
}

async function loadStats() {
  const s = await api(`/stats/${state.pool.pairKey}`);
  $("#p-stats").textContent = s.staleRate == null ? "no swaps yet" : `${(s.staleRate * 100).toFixed(1)}%`;
  $("#p-stats-sub").textContent = `built ${s.built} · stale ${s.stale} · rebuilt ${s.rebuilt} · failed ${s.failed} — counted by this API since ${new Date(s.since).toLocaleString()}, not read from the chain`;
}

// Unlock-aware liquidity: only where the base is a token.
async function loadUnlocks() {
  const box = $("#unlocks");
  box.hidden = state.pool.pair.base.policy === "";
  if (box.hidden) return;
  const u = await api(`/unlocks/${state.pool.pairKey}`);
  const unit = esc(baseL());
  $("#unlock-totals").innerHTML = `
    <dt>Claimable now</dt><dd>${fmt(u.claimable)} ${unit}</dd>
    <dt>Unlocking in 7 days</dt><dd>${fmt(u.unlocksIn7d)} ${unit}</dd>
    <dt>Unlocking in 30 days</dt><dd>${fmt(u.unlocksIn30d)} ${unit}</dd>
    <dt>Bids could buy now</dt><dd>${fmt(u.buySideDepth)} ${unit} (before fees)</dd>
    <dt>Bids against 30 days of supply</dt><dd>${u.depthCoverBps === null ? "nothing coming" : (Number(u.depthCoverBps) / 100).toFixed(1) + "%"}</dd>`;
  $("#unlock-table tbody").innerHTML = u.schedules
    .map((x) => `<tr><td>${fmt(x.stillLocked)} ${unit}</td><td>${fmt(x.claimable)}</td><td>${fmt(x.unlocksIn7d)}</td><td>${fmt(x.unlocksIn30d)}</td><td>${new Date(x.endTime).toLocaleDateString()}</td></tr>`)
    .join("");
}

async function loadDepth() {
  loadUnlocks().catch(fail);
  const d = await api(`/depth/${state.pool.pairKey}`);
  const bins = d.bins;
  const val = (b) => Number(BigInt(b.base)) + Number((BigInt(b.quote) * SCALE) / BigInt(b.price)); // in base units
  const max = Math.max(1, ...bins.map(val));
  $("#depth").innerHTML = bins
    .map((b) => `<div class="bar ${b.side}" title="bin ${b.index} · price ${fmtPrice(b.price)} · ${fmt(b.base)} ${esc(baseL())} · ${fmt(b.quote)} ${esc(quoteL())}"><div class="fill" style="height:${Math.max(2, (val(b) / max) * 140)}px"></div><div class="lbl">${b.index}</div></div>`)
    .join("");
  // How much of the pool's liquidity sits in its largest bins.
  $("#depth-largest").textContent = d.largestBins.length
    ? "Largest bins: " + d.largestBins.map((b) => `bin ${b.index} holds ${(Number(b.shareBps) / 100).toFixed(1)}%`).join(", ")
    : "";
  $("#depth-table tbody").innerHTML = bins
    .map((b) => `<tr><td>${b.index}</td><td>${fmtPrice(b.price)}</td><td>${fmt(b.base)} ${esc(baseL())}</td><td>${fmt(b.quote)} ${esc(quoteL())}</td><td>${b.side}</td></tr>`)
    .join("");
  $("#depth-table thead").innerHTML = `<tr><th>Bin</th><th>Price (${esc(quoteL())}/${esc(baseL())})</th><th>Base${fixtureBadge(state.pool.pair.base)}</th><th>Quote${fixtureBadge(state.pool.pair.quote)}</th><th>Side</th></tr>`;
}

// ------------------------------------------------------------------- swap

function swapRequest(form) {
  const f = new FormData(form);
  const side = f.get("side");
  const exact = f.get("exact");
  return { pair: state.pool.pairKey, side, exact, amount: toUnits(f.get("amount")).toString(), ...(f.get("maxBins") ? { maxBins: f.get("maxBins") } : {}) };
}

$("#swap-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  try {
    const req = swapRequest(ev.target);
    const q = await api("/quote?" + new URLSearchParams({ kind: "swap", ...req }));
    const inL = req.side === "buy" ? quoteL() : baseL();
    const outL = req.side === "buy" ? baseL() : quoteL();
    let html = `<dl class="kv">
      <dt>You pay</dt><dd>${fmt(q.amountIn)} ${esc(inL)}</dd>
      <dt>You receive</dt><dd>${fmt(q.amountOut)} ${esc(outL)}</dd>
      <dt>Fee (stays in the bins)</dt><dd>${fmt(q.fee)} ${esc(inL)}</dd>
      ${q.protocolFee != null ? `<dt>Protocol fee (${Number(q.protocolFeeBps) / 100}%, to the treasury)</dt><dd>${fmt(q.protocolFee)} ${esc(inL)}, paid on top</dd>` : ""}
      <dt>Minimum received</dt><dd>${fmt(q.minReceived)} ${esc(outL)}</dd>
      <dt>Bins used</dt><dd>${q.binsUsed}${q.binsUsed > 1 ? ` (quote uses ${q.binsUsed} bins)` : ""}</dd>
      <dt>Price after</dt><dd>${fmtPrice(q.newPrice)} (bin ${q.newActiveIndex})</dd>
      <dt>Valid until</dt><dd>${new Date(q.validUntil).toLocaleTimeString()}</dd>
    </dl>`;
    html += `<table><thead><tr><th>Bin</th><th>Price</th><th>In</th><th>Out</th></tr></thead><tbody>${q.legs
      .map((l) => `<tr><td>${l.index}</td><td>${fmtPrice(l.price)}</td><td>${fmt(l.amountIn)}</td><td>${fmt(l.amountOut)}</td></tr>`)
      .join("")}</tbody></table>`;
    if (!q.fillable) html += `<p class="error">Cannot fill: ${esc(q.failure)}</p>`;
    else html += `<div class="actions"><button id="swap-go">Sign and swap</button></div>`;
    $("#swap-quote").innerHTML = html;
    compareFlat(req).catch(() => ($("#swap-compare").innerHTML = ""));
    const go = $("#swap-go");
    if (go)
      go.onclick = async () => {
        try {
          needWallet();
          const built = await api("/build/swap", { ...req, address: state.address });
          await signAndSubmit(built, "swap");
        } catch (e) {
          fail(e);
        }
      };
  } catch (e) {
    fail(e);
  }
});

/** The same input on a flat (full-range, constant-product) pool of the same value: a model, beside the real quote. */
async function compareFlat(req) {
  if (req.exact !== "in") {
    $("#swap-compare").innerHTML = "";
    return;
  }
  const c = await api("/compare?" + new URLSearchParams({ pair: req.pair, side: req.side, amount: req.amount }));
  const outL = req.side === "buy" ? baseL() : quoteL();
  const pct = (bps) => (bps === null ? "–" : (bps / 100).toFixed(2) + "%");
  $("#swap-compare").innerHTML = `<h2>Same trade on a flat pool</h2>
    <p class="note">A model: a constant-product pool holding the same ${fmt(c.liquidityInQuote)} ${esc(quoteL())} of value across every price, at the same fee. BinTide's side is the executable quote above.</p>
    <table><thead><tr><th></th><th>You receive</th><th>Lost to price impact</th></tr></thead><tbody>
      <tr><td>BinTide bins</td><td>${fmt(c.bintide.amountOut)} ${esc(outL)}</td><td>${pct(c.bintide.impactBps)}</td></tr>
      <tr><td>Flat pool (model)</td><td>${fmt(c.flat.amountOut)} ${esc(outL)}</td><td>${pct(c.flat.impactBps)}</td></tr>
    </tbody></table>`;
}

// ------------------------------------------------------ deposit and limit

$("#deposit-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  try {
    const f = new FormData(ev.target);
    const body = { pair: state.pool.pairKey, index: String(f.get("index")).trim(), base: toUnits(f.get("base")).toString(), quote: toUnits(f.get("quote")).toString() };
    const q = await api("/quote?" + new URLSearchParams({ kind: "deposit", ...body }));
    let html = `<dl class="kv"><dt>Bin</dt><dd>${q.index} at ${fmtPrice(q.price)}</dd><dt>Role</dt><dd>${esc(q.role)}</dd><dt>Shares minted</dt><dd>${fmt(q.shares, 0)}</dd><dt>Bin exists</dt><dd>${q.binExists ? "yes" : "no: use a limit order to create it"}</dd></dl>`;
    if (!q.fillable) html += `<p class="error">${esc(q.failure)}</p>`;
    else if (q.binExists) html += `<div class="actions"><button id="dep-go">Sign and deposit</button></div>`;
    $("#deposit-quote").innerHTML = html;
    const go = $("#dep-go");
    if (go)
      go.onclick = async () => {
        try {
          needWallet();
          await signAndSubmit(await api("/build/deposit", { ...body, address: state.address }), "deposit");
        } catch (e) {
          fail(e);
        }
      };
  } catch (e) {
    fail(e);
  }
});

$("#limit-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  try {
    const f = new FormData(ev.target);
    const body = { pair: state.pool.pairKey, side: f.get("side"), price: toPrice(f.get("price")).toString(), amount: toUnits(f.get("amount")).toString() };
    const q = await api("/quote?" + new URLSearchParams({ kind: "limit", ...body }));
    let html = `<dl class="kv"><dt>Bin</dt><dd>${q.index} at ${fmtPrice(q.price)}</dd><dt>Shares minted</dt><dd>${fmt(q.shares, 0)}</dd><dt>Bin exists</dt><dd>${q.binExists ? "yes" : "no: the first transaction creates it (2 ADA rent kept by the bin), the second deposits"}</dd></dl>`;
    if (!q.fillable) html += `<p class="error">${esc(q.failure)}</p>`;
    else html += `<div class="actions"><button id="lim-go">Sign and place</button></div>`;
    $("#limit-quote").innerHTML = html;
    const go = $("#lim-go");
    if (go)
      go.onclick = async () => {
        try {
          needWallet();
          const r = await api("/build/limit", { ...body, address: state.address });
          await signAndSubmit(r, r.step === "addBin" ? "new bin" : "limit order");
          if (r.step === "addBin") status("The bin is being created. When it lands, press “Sign and place” again to deposit.", "ok");
        } catch (e) {
          fail(e);
        }
      };
  } catch (e) {
    fail(e);
  }
});

// --------------------------------------------------- position and cover

const positionId = () => `${state.pool.poolId}:${state.address}`;

async function loadPosition() {
  if (!state.pool || !state.address) return;
  const all = await api(`/positions/${state.address}`);
  const p = all.find((x) => x.poolId === state.pool.poolId);
  $("#position-hint").textContent = p ? "" : "This wallet holds no shares of this pool, and no cover on it.";
  if (!p) {
    $("#position").innerHTML = "";
    return;
  }
  let html = `<table><thead><tr><th>Bin</th><th>Price</th><th>Shares</th><th>Redeems ${esc(baseL())}</th><th>Redeems ${esc(quoteL())}</th></tr></thead><tbody>${p.bins
    .map((b) => `<tr><td>${b.index}</td><td>${fmtPrice(b.price)}</td><td>${fmt(b.shares, 0)} of ${fmt(b.totalShares, 0)}</td><td>${fmt(b.base)}</td><td>${fmt(b.quote)}</td></tr>`)
    .join("")}</tbody></table>`;
  html += `<dl class="kv" style="margin-top:10px"><dt>Redemption value now</dt><dd>${fmt(p.valueInQuote)} ${esc(quoteL())}</dd><dt>In range</dt><dd>${p.inRange ? "yes" : "no"}</dd>`;
  if (p.holdValueInQuote !== undefined) html += `<dt>Hold value</dt><dd>${fmt(p.holdValueInQuote)} ${esc(quoteL())}</dd><dt>vs hold (fees included)</dt><dd>${fmt(p.vsHold)}</dd>`;
  html += `</dl>`;
  if (p.warnings.length) html += `<ul class="warn">${p.warnings.map((w) => `<li>${esc(w)}</li>`).join("")}</ul>`;
  if (p.cover && p.cover.length) {
    html += `<h2>Cover on this position</h2><table><thead><tr><th>Policy</th><th>State</th><th>Bins</th><th>Cap</th><th>Cover</th><th>Deductible</th><th>Expires</th><th></th></tr></thead><tbody>${p.cover
      .map(
        (c) =>
          `<tr><td class="mono">${esc(c.policyName.slice(0, 12))}…</td><td>${c.state}${c.heldSince ? ` since ${new Date(Number(c.heldSince)).toLocaleString()}` : ""}</td><td>${c.bins.join(", ")}</td><td>${fmt(c.cap)} ADA</td><td>${Number(c.coverBps) / 100}%</td><td>${fmt(c.deductible)} ADA</td><td>${new Date(Number(c.termEnd)).toLocaleString()}${c.expired ? " (passed)" : ""}</td><td><button class="secondary" data-settle="${esc(c.policyName)}">Settle</button> <button class="secondary" data-hold="${esc(c.policyName)}">Hold</button></td></tr>`,
      )
      .join("")}</tbody></table><p class="note">Settle closes the policy at the latest external price (Pyth, or the TESTNET FIXTURE feed): the payout and your shares come back to this wallet. If the external price and the pool's observation diverge beyond tolerance, or depth is below the floor, the payout is held instead and becomes claimable when that clears or after the grace period.</p>`;
  }
  $("#position").innerHTML = html;
  document.querySelectorAll("[data-settle]").forEach((b) => (b.onclick = () => coverAction("settle", b.dataset.settle)));
  document.querySelectorAll("[data-hold]").forEach((b) => (b.onclick = () => coverAction("hold", b.dataset.hold)));
}

$("#alerts-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  try {
    needWallet();
    const limit = new FormData(ev.target).get("limit");
    const q = limit ? "?" + new URLSearchParams({ maxExposureBps: String(Math.round(Number(limit) * 100)) }) : "";
    const alerts = (await api(`/alerts/${state.address}${q}`)).filter((a) => a.positionId.startsWith(state.pool.poolId));
    $("#alerts").innerHTML = alerts.length
      ? `<ul class="warn">${alerts.map((a) => `<li><strong>${esc(a.kind)}</strong>: ${esc(a.message)}</li>`).join("")}</ul>`
      : `<p class="muted">No alerts for this position.</p>`;
  } catch (e) {
    fail(e);
  }
});

$("#rebalance-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  try {
    needWallet();
    const bins = new FormData(ev.target).get("bins");
    const r = await api("/rebalance?" + new URLSearchParams({ positionId: positionId(), bins }));
    let html = `<dl class="kv"><dt>Value now</dt><dd>${fmt(r.valueInQuote)} ${esc(quoteL())}</dd><dt>Withdraw</dt><dd>bins ${r.withdraw.join(", ")}</dd>`;
    if (r.swap) {
      const inL = r.swap.side === "buy" ? quoteL() : baseL();
      const outL = r.swap.side === "buy" ? baseL() : quoteL();
      html += `<dt>Swap</dt><dd>${r.swapQuote.fillable ? `pay ${fmt(r.swapQuote.amountIn)} ${esc(inL)} for ${fmt(r.swap.amountOut)} ${esc(outL)}, fee ${fmt(r.swapQuote.fee)} ${esc(inL)}` : `cannot fill: ${esc(r.swapQuote.failure)}`}</dd>`;
    } else html += `<dt>Swap</dt><dd>none needed</dd>`;
    html += `<dt>Swap cost</dt><dd>${fmt(r.costInQuote)} ${esc(quoteL())}</dd><dt>Transactions</dt><dd>${r.transactions}</dd></dl>`;
    html += `<table><thead><tr><th>Bin</th><th>Deposit ${esc(baseL())}</th><th>Deposit ${esc(quoteL())}</th></tr></thead><tbody>${r.deposits
      .map((d) => `<tr><td>${d.index}</td><td>${fmt(d.base)}</td><td>${fmt(d.quote)}</td></tr>`)
      .join("")}</tbody></table>`;
    $("#rebalance").innerHTML = html;
  } catch (e) {
    fail(e);
  }
});

async function coverAction(kind, policy) {
  try {
    needWallet();
    const path = kind === "settle" ? "/build/settle" : "/build/hold";
    const r = await api(path, { poolId: state.pool.poolId, policy, address: state.address });
    if (kind === "settle") status(`Payout ${fmt(r.payout)} ADA (hold ${fmt(r.hold)}, redemption ${fmt(r.redeem)}, at the fixture price).`);
    await signAndSubmit(r, kind === "settle" ? "settlement" : "hold");
  } catch (e) {
    fail(e);
  }
}

$("#entry-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  try {
    needWallet();
    const f = new FormData(ev.target);
    const price = BigInt((await api(`/price/${state.pool.pairKey}`)).activePrice);
    const steps = [-30n, -20n, -10n, 0n, 10n, 20n, 30n];
    const prices = steps.map((s) => (price * (100n + s)) / 100n);
    const params = { positionId: positionId(), prices: prices.join(",") };
    if (f.get("entryBase") || f.get("entryQuote")) Object.assign(params, { entryBase: toUnits(f.get("entryBase")).toString(), entryQuote: toUnits(f.get("entryQuote")).toString() });
    const rows = await api("/simulate?" + new URLSearchParams(params));
    $("#scenarios").innerHTML = `<table><thead><tr><th>Price move</th><th>Price</th><th>${esc(baseL())}</th><th>${esc(quoteL())}</th><th>Value (${esc(quoteL())})</th><th>Hold value</th></tr></thead><tbody>${rows
      .map((r, i) => `<tr><td>${steps[i] > 0n ? "+" : ""}${steps[i]}%</td><td>${fmtPrice(r.price)}</td><td>${fmt(r.base)}</td><td>${fmt(r.quote)}</td><td>${fmt(r.valueInQuote)}</td><td>${r.holdValueInQuote !== undefined ? fmt(r.holdValueInQuote) : "–"}</td></tr>`)
      .join("")}</tbody></table>`;
  } catch (e) {
    fail(e);
  }
});

$("#cover-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  try {
    needWallet();
    const f = new FormData(ev.target);
    const params = {
      positionId: positionId(),
      cap: toUnits(f.get("cap")).toString(),
      termMs: String(BigInt(String(f.get("days")).trim() || "0") * 86_400_000n),
      coverBps: String(Math.round(Number(f.get("pct") || 80) * 100)),
      deductible: toUnits(f.get("deductible")).toString(),
    };
    const q = await api("/cover/quote?" + new URLSearchParams(params));
    let html = `<dl class="kv">
      <dt>Covered bins</dt><dd>${q.positions.map((p) => `${p.index} (${fmt(p.shares, 0)} shares)`).join(", ")}</dd>
      <dt>Entry (hold) amounts</dt><dd>${fmt(q.entry.base)} ${esc(baseL())} + ${fmt(q.entry.quote)} ${esc(quoteL())}</dd>
      <dt>Cap</dt><dd>${fmt(q.cap)} ADA at ${Number(q.coverBps) / 100}% over a ${fmt(q.deductible)} ADA deductible</dd>
      <dt>Premium (a model)</dt><dd>${fmt(q.premium)} ADA (${Number(q.rateBps) / 100}% of the cap)</dd>
      <dt>Width / distance</dt><dd>${q.widthBins} bin(s) / ${q.distanceBins} bin(s) from the price</dd>
      <dt>Cover pool utilisation after</dt><dd>${Number(q.utilisationBps) / 100}%</dd>
      <dt>Term ends</dt><dd>${new Date(Number(q.termEnd)).toLocaleString()}</dd>
    </dl>`;
    if (!q.fillable) html += `<p class="error">${esc(q.failure)}</p>`;
    else html += `<div class="actions"><button id="cover-go">Sign and buy cover</button></div>`;
    $("#cover-quote").innerHTML = html;
    const go = $("#cover-go");
    if (go)
      go.onclick = async () => {
        try {
          await signAndSubmit(await api("/build/cover", { ...params, address: state.address }), "cover purchase");
        } catch (e) {
          fail(e);
        }
      };
  } catch (e) {
    fail(e);
  }
});

// ----------------------------------------------------------- solvency

async function loadSolvency() {
  let c;
  try {
    c = await api(`/cover/pool/${state.pool.pairKey}`);
  } catch (e) {
    $("#solvency").innerHTML = `<p class="muted">Range Cover is not deployed for this pool (${esc(e.message)}).</p>`;
    return;
  }
  const util = Number(c.utilisationBps) / 100;
  const card = (t, v, s = "") => `<div class="card"><h3>${t}</h3><div class="big">${v}</div><div class="muted">${s}</div></div>`;
  $("#solvency").innerHTML =
    card("Underwriter capital", `${fmt(c.capital)} ADA`) +
    card("Liabilities (caps of active policies)", `${fmt(c.reserved)} ADA`) +
    card("Utilisation", `${util.toFixed(2)}%`, util >= 80 ? '<strong class="error">near capacity</strong>' : "") +
    card("Available to underwrite", `${fmt(c.available)} ADA`, `total cover cap ${fmt(c.maxTotalCover)} ADA`) +
    card("Withdrawable by underwriters now", `${fmt(c.withdrawable)} ADA`, "capital above the liabilities") +
    (c.periodLeft == null
      ? ""
      : card("Cover left for sale this period", `${fmt(c.periodLeft)} ADA`, `per-term cap ${fmt(c.maxCoverPerPeriod)} ADA every ${Number(c.periodMs) / 86_400_000} days`)) +
    (Number(c.vestMs) > 0
      ? card("Payout streaming", `${Number(c.vestMs) / 86_400_000} days`, `payouts of ${fmt(c.vestMin)} ADA or more vest to the owner (contracts library linear vesting)`)
      : "");
}

// -------------------------------------------------------------- checkout

$("#checkout-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  try {
    const f = new FormData(ev.target);
    const plain = (k) => String(f.get(k) ?? "").replace(/,/g, "").trim();
    // A shop's naira price becomes tUSD at the rate typed, rounded up.
    let units;
    let shop = null;
    if (plain("priceNgn")) {
      const price = toUnits(plain("priceNgn"));
      const rate = plain("ngnRate") ? toUnits(plain("ngnRate")) : 0n;
      if (rate <= 0n) throw new Error("enter the naira rate you use for one tUSD");
      units = (price * 1_000_000n + rate - 1n) / rate;
      shop = `NGN ${Number(plain("priceNgn")).toLocaleString()} at NGN ${Number(plain("ngnRate")).toLocaleString()} per tUSD (your rate)`;
    } else if (plain("amount")) units = toUnits(plain("amount"));
    else throw new Error("enter an invoice in tUSD, or a price in naira");
    const amount = units.toString();
    const paying = baseL();
    const maxIn = f.get("maxIn") ? toUnits(f.get("maxIn")).toString() : undefined;
    const depthFloor = f.get("depthFloor") ? toUnits(f.get("depthFloor")).toString() : undefined;
    const q = await api(
      "/checkout/quote?" + new URLSearchParams({ pair: state.pool.pairKey, amount, ...(maxIn ? { maxIn } : {}), ...(depthFloor ? { depthFloor } : {}) }),
    );
    // The card gateway's fee, from terms the user enters (BinTide ships none:
    // the figure in the project description could not be verified).
    // The gateway's fee in naira on the same invoice (BinTide does not convert naira).
    const num = (k) => Number(String(f.get(k) ?? "").replace(/,/g, ""));
    let gateway = null;
    if ((f.get("gwNgn") || plain("priceNgn")) && f.get("gwPct")) {
      const ngn = f.get("gwNgn") ? num("gwNgn") : num("priceNgn");
      let g = (ngn * num("gwPct")) / 100 + (f.get("gwWaive") && ngn < num("gwWaive") ? 0 : num("gwFlat") || 0);
      if (f.get("gwCap") && g > num("gwCap")) g = num("gwCap");
      gateway = `NGN ${g.toLocaleString(undefined, { maximumFractionDigits: 2 })} on NGN ${ngn.toLocaleString()}, settled next working day (T+1)`;
    }
    state.checkoutGateway = gateway;
    let html = `<dl class="kv">
      ${shop ? `<dt>Shop price</dt><dd>${esc(shop)}</dd>` : ""}
      <dt>Recipient receives</dt><dd>${fmt(q.amountOut)} ${esc(quoteL())} (exactly)</dd>
      <dt>You pay</dt><dd>${fmt(q.amountIn)} ${esc(paying)}</dd>
      <dt>Swap fee (stays in the bins)</dt><dd>${fmt(q.fee)} ${esc(paying)}</dd>
      ${q.protocolFee != null ? `<dt>Protocol fee (to the treasury)</dt><dd>${fmt(q.protocolFee)} ${esc(paying)}, paid on top</dd>` : ""}
      <dt>Bins used</dt><dd>${q.binsUsed}</dd>
      ${q.depth ? `<dt>Depth near the price</dt><dd>${fmt(q.depth.near)} ${esc(quoteL())} (floor ${fmt(q.depth.floor)}; feed updated ${Math.round(q.depth.ageMs / 60000)} min ago)</dd>` : ""}
      <dt>Network fee</dt><dd>shown after the build</dd>
      ${gateway !== null ? `<dt>Card gateway (Paystack NG list price)</dt><dd>${esc(gateway)}</dd>` : ""}
      <dt>Bridge or naira conversion</dt><dd>not measured (outside this build)</dd>
      <dt>Valid until</dt><dd>${new Date(q.validUntil).toLocaleTimeString()}</dd>
    </dl>`;
    if (!q.fillable) html += `<p class="error">Refused: ${esc(q.failure)}</p>`;
    else html += `<div class="actions"><button id="checkout-go">Build, sign and pay</button></div>`;
    $("#checkout-quote").innerHTML = html;
    const go = $("#checkout-go");
    if (go)
      go.onclick = async () => {
        try {
          needWallet();
          const built = await api("/build/checkout", { pair: state.pool.pairKey, receive: "quote", amount, ...(maxIn ? { maxIn } : {}), ...(depthFloor ? { depthFloor } : {}), recipient: f.get("recipient"), address: state.address });
          const txHash = await signAndSubmit(built, "payment");
          $("#receipt").innerHTML = `<div class="card"><h3>Receipt</h3><dl class="kv">
            <dt>Paid to</dt><dd class="mono">${esc(f.get("recipient"))}</dd>
            <dt>Amount</dt><dd>${fmt(built.quote.amountOut)} ${esc(quoteL())} <span class="badge">TESTNET FIXTURE</span></dd>
            <dt>Cost</dt><dd>${fmt(built.quote.amountIn)} ${esc(paying)}, of which swap fee ${fmt(built.quote.fee)} ${esc(paying)}</dd>
            <dt>Network fee</dt><dd>${fmt(built.fee)} ADA, plus the minimum ADA the supplier's token output carries</dd>
            <dt>Full cost on chain</dt><dd>${fmt(BigInt(built.quote.amountIn) + BigInt(built.quote.protocolFee ?? 0))} ${esc(paying)} (swap, swap fee and protocol fee) plus ${fmt(built.fee)} ADA network fee, for ${fmt(built.quote.amountOut)} ${esc(quoteL())}</dd>
            ${state.checkoutGateway != null ? `<dt>Card gateway (Paystack NG list price)</dt><dd>${esc(state.checkoutGateway)}</dd>` : ""}
            <dt>Off-ramp to naira</dt><dd>not measured (outside this build)</dd>
            <dt>Transaction</dt><dd class="mono">${esc(txHash)}</dd>
            <dt>Time</dt><dd>${new Date().toLocaleString()}</dd></dl></div>`;
        } catch (e) {
          fail(e);
        }
      };
  } catch (e) {
    fail(e);
  }
});

// ------------------------------------------------------------------ live

function listenEvents() {
  if (!window.EventSource) return;
  const src = new EventSource("events");
  const show = (type) => (ev) => {
    const e = JSON.parse(ev.data);
    if (state.pool && e.poolId !== state.pool.poolId) return;
    const list = $("#events");
    if (list.querySelector(".muted")) list.innerHTML = "";
    const what =
      e.txHash !== undefined
        ? `${type}${e.bins ? ` in bin${e.bins.length > 1 ? "s" : ""} ${e.bins.map((b) => b.index).join(", ")}` : ""} <span class="mono">${esc(e.txHash.slice(0, 16))}…</span>`
        : `${type}: policy <span class="mono">${esc(e.policy.slice(0, 12))}…</span>, cap ${fmt(e.cap)} ADA`;
    list.insertAdjacentHTML("afterbegin", `<li>${new Date().toLocaleTimeString()} · ${what}</li>`);
    while (list.children.length > 12) list.lastChild.remove();
    if (type === "fill" || type === "bin-change") refresh().catch(() => {});
  };
  for (const t of ["fill", "bin-change", "observation", "cover-bought", "cover-held", "cover-closed"]) src.addEventListener(t, show(t));
}

// ------------------------------------------------------------------ boot

document.querySelectorAll("nav button").forEach((b) =>
  b.addEventListener("click", () => {
    document.querySelectorAll("nav button").forEach((x) => x.classList.toggle("active", x === b));
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.id === "tab-" + b.dataset.tab));
  }),
);
$("#pool").addEventListener("change", (e) => selectPool(Number(e.target.value)));
$("#connect").addEventListener("click", connect);

listWallets();
setTimeout(listWallets, 800); // wallets inject window.cardano after load
loadPools().catch(fail);
listenEvents();
setInterval(() => state.pool && refresh(), 30_000);
