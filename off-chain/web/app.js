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
    await Promise.all([loadPrice(), loadDepth(), loadSolvency(), state.address ? loadPosition() : null]);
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
    $("#p-ext-sub").innerHTML = `${unit} · signed ${Math.round(p.external.ageMs / 60000)} min ago · ${(p.external.divergenceBps / 100).toFixed(2)}% from the pool's observation`;
  } else {
    $("#p-ext").textContent = "none";
    $("#p-ext-sub").textContent = "no fixture price published for this pool";
  }
}

async function loadDepth() {
  const d = await api(`/depth/${state.pool.pairKey}`);
  const bins = d.bins;
  const val = (b) => Number(BigInt(b.base)) + Number((BigInt(b.quote) * SCALE) / BigInt(b.price)); // in base units
  const max = Math.max(1, ...bins.map(val));
  $("#depth").innerHTML = bins
    .map((b) => `<div class="bar ${b.side}" title="bin ${b.index} · price ${fmtPrice(b.price)} · ${fmt(b.base)} ${esc(baseL())} · ${fmt(b.quote)} ${esc(quoteL())}"><div class="fill" style="height:${Math.max(2, (val(b) / max) * 140)}px"></div><div class="lbl">${b.index}</div></div>`)
    .join("");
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
      .join("")}</tbody></table><p class="note">Settle closes the policy at the latest TESTNET FIXTURE price: the payout and your shares come back to this wallet. If the external price and the pool's observation diverge beyond tolerance, or depth is below the floor, the payout is held instead and becomes claimable when that clears or after the grace period.</p>`;
  }
  $("#position").innerHTML = html;
  document.querySelectorAll("[data-settle]").forEach((b) => (b.onclick = () => coverAction("settle", b.dataset.settle)));
  document.querySelectorAll("[data-hold]").forEach((b) => (b.onclick = () => coverAction("hold", b.dataset.hold)));
}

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
    card("Withdrawable by underwriters now", `${fmt(c.withdrawable)} ADA`, "capital above the liabilities");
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
setInterval(() => state.pool && refresh(), 30_000);
