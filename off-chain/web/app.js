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

/** Sign a built transaction in the wallet, submit it through the API, and say what happened. */
async function signAndSubmit(built, what, done) {
  needWallet();
  status(`Check the ${esc(what)} in your wallet and sign it…`);
  const witness = await state.wallet.signTx(built.tx, true);
  const { txHash } = await api("/submit", { tx: built.tx, witness });
  status(`<strong>Sent.</strong> ${esc(done || `Your ${what} is on its way.`)} It usually shows within a minute. <span class="muted mono">Transaction ${esc(txHash)}</span>`, "ok");
  window.scrollTo({ top: 0, behavior: "smooth" });
  setTimeout(() => refresh().catch(() => {}), 45_000);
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
  fillChoices();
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
  const forPool = state.pool;
  const p = await api(`/price/${state.pool.pairKey}`);
  if (state.pool !== forPool) return; // the pool changed while this loaded
  const unit = `${quoteL()} per ${baseL()}`;
  $("#p-active").textContent = fmtPrice(p.activePrice);
  showMarket(p.activePrice);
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
  const forPool = state.pool;
  const s = await api(`/stats/${state.pool.pairKey}`);
  if (state.pool !== forPool) return; // the pool changed while this loaded
  $("#p-stats").textContent = s.staleRate == null ? "no swaps yet" : `${(s.staleRate * 100).toFixed(1)}%`;
  $("#p-stats-sub").textContent = `built ${s.built} · stale ${s.stale} · rebuilt ${s.rebuilt} · failed ${s.failed} — counted by this API since ${new Date(s.since).toLocaleString()}, not read from the chain`;
}

// Unlock-aware liquidity: only where the base is a token.
async function loadUnlocks() {
  const box = $("#unlocks");
  box.hidden = state.pool.pair.base.policy === "";
  if (box.hidden) return;
  const forPool = state.pool;
  const u = await api(`/unlocks/${state.pool.pairKey}`);
  if (state.pool !== forPool) return; // the pool changed while this loaded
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
  loadVesting().catch(fail);
  const forPool = state.pool;
  const d = await api(`/depth/${state.pool.pairKey}`);
  if (state.pool !== forPool) return; // the pool changed while this loaded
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

// ----------------------------------------------- choices named by the pool

function fillChoices() {
  const b = esc(baseL()), q = esc(quoteL());
  $("#swap-side").innerHTML = `<option value="buy">${q} (receive ${b})</option><option value="sell">${b} (receive ${q})</option>`;
  $("#earn-token").innerHTML = `<option value="base">${b}</option><option value="quote">${q}</option>`;
  $("#limit-side").innerHTML = `<option value="sell">sell ${b} at a higher price</option><option value="buy">buy ${b} at a lower price</option>`;
  $("#limit-price-label").firstChild.textContent = `Price (${quoteL()} for 1 ${baseL()}) `;
  for (const id of ["#swap-quote", "#deposit-quote", "#limit-quote", "#bin-quote", "#cover-quote", "#market-quote"]) $(id).innerHTML = "";
  $("#market-odds").textContent = "–";
  $("#market-sub").textContent = state.pool.pair.base.policy === "" ? "Choose the tYES pool above to see the market." : "";
}

/** Run `render` on submit, with errors shown in the status line. */
function onSubmit(sel, run) {
  $(sel).addEventListener("submit", async (ev) => {
    ev.preventDefault();
    try {
      status("");
      await run(new FormData(ev.target), ev.target);
    } catch (e) {
      fail(e);
    }
  });
}

/** A button under a preview that builds and signs. */
function onGo(sel, run) {
  const el = $(sel);
  if (!el) return;
  el.onclick = async () => {
    el.disabled = true;
    try {
      needWallet();
      await run();
    } catch (e) {
      fail(e);
    } finally {
      el.disabled = false;
    }
  };
}

const goButton = (id, label) => `<div class="actions"><button id="${id}">${state.wallet ? label : "Connect a wallet to continue"}</button></div>`;

// ------------------------------------------------------------------- swap

/** How far the average price is from the first price used, in percent (fees aside). */
function priceImpact(q) {
  if (!q.legs.length) return 0;
  const first = Number(q.legs[0].price);
  let weight = 0, sum = 0;
  for (const l of q.legs) {
    weight += Number(l.amountOut);
    sum += Number(l.price) * Number(l.amountOut);
  }
  return weight ? (Math.abs(sum / weight - first) / first) * 100 : 0;
}

let quoteTimer = null;

async function showSwap(req, notice = "", box = "#swap-quote") {
  // One preview at a time: its ids are shared by the swap and market screens.
  for (const other of ["#swap-quote", "#market-quote"]) if (other !== box) $(other).innerHTML = "";
  const q = await api("/quote?" + new URLSearchParams({ kind: "swap", ...req }));
  const inL = req.side === "buy" ? quoteL() : baseL();
  const outL = req.side === "buy" ? baseL() : quoteL();
  clearInterval(quoteTimer);
  if (!q.fillable) {
    $(box).innerHTML = `<p class="error">This swap cannot be filled: ${esc(q.failure)}</p>`;
    return;
  }
  const total = BigInt(q.amountIn) + BigInt(q.protocolFee ?? 0);
  $(box).innerHTML = `${notice ? `<p class="notice">${esc(notice)}</p>` : ""}
    <div class="summary">
      <div><span>You pay</span><strong>${fmt(total)} ${esc(inL)}</strong></div>
      <div><span>You receive (estimated)</span><strong>${fmt(q.amountOut)} ${esc(outL)}</strong></div>
    </div>
    <dl class="kv">
      <dt>You receive at least</dt><dd>${fmt(q.minReceived)} ${esc(outL)}</dd>
      <dt>Price impact</dt><dd>${priceImpact(q).toFixed(2)}%</dd>
      <dt>Swap fee (included)</dt><dd>${fmt(q.fee)} ${esc(inL)}</dd>
      ${q.protocolFee != null ? `<dt>Protocol fee (included)</dt><dd>${fmt(q.protocolFee)} ${esc(inL)}</dd>` : ""}
      <dt>Network fee</dt><dd>shown by your wallet</dd>
      <dt>Quote expires in</dt><dd id="swap-expiry"></dd>
    </dl>
    ${goButton("swap-go", "Sign and swap")}
    <details><summary>How this swap works</summary>
      <p class="note">The pool keeps liquidity at separate price levels (bins). Your swap uses ${q.binsUsed} of them, best price first.</p>
      <table><thead><tr><th>Bin</th><th>Price</th><th>In</th><th>Out</th></tr></thead><tbody>${q.legs.map((l) => `<tr><td>${l.index}</td><td>${fmtPrice(l.price)}</td><td>${fmt(l.amountIn)}</td><td>${fmt(l.amountOut)}</td></tr>`).join("")}</tbody></table>
      <div id="swap-compare"></div>
    </details>`;
  compareFlat(req).catch(() => {});
  let expired = false;
  const tick = () => {
    const left = Math.round((Number(q.validUntil) - Date.now()) / 1000);
    expired = left <= 0;
    const el = $("#swap-expiry");
    if (el) el.textContent = expired ? "expired: this quote is out of date" : `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
    if (expired) {
      clearInterval(quoteTimer);
      const go = $("#swap-go");
      if (go) go.textContent = "Refresh quote";
    }
  };
  tick();
  if (!expired) quoteTimer = setInterval(tick, 1000);
  const go = $("#swap-go");
  go.onclick = async () => {
    go.disabled = true;
    try {
      if (expired) return await showSwap(req, "That quote was out of date, so here is a new one. Check it, then sign.", box);
      needWallet();
      // Re-quote first: if the bins changed, show the new numbers instead of signing old ones.
      const now = await api("/quote?" + new URLSearchParams({ kind: "swap", ...req }));
      if (now.amountOut !== q.amountOut || now.amountIn !== q.amountIn)
        return await showSwap(req, "The pool changed since your preview, so we refreshed the quote. Check the new amounts, then sign.", box);
      await signAndSubmit(await api("/build/swap", { ...req, address: state.address }), "swap", `You are swapping ${fmt(total)} ${inL} for about ${fmt(q.amountOut)} ${outL}.`);
      clearInterval(quoteTimer);
      $(box).innerHTML = "";
    } catch (e) {
      fail(e);
    } finally {
      go.disabled = false;
    }
  };
}

onSubmit("#swap-form", (f) =>
  showSwap({ pair: state.pool.pairKey, side: f.get("side"), exact: f.get("exact"), amount: toUnits(f.get("amount")).toString(), ...(f.get("maxBins") ? { maxBins: f.get("maxBins") } : {}) }),
);

/** The same input on a flat (full-range, constant-product) pool of the same value: a model, beside the real quote. */
async function compareFlat(req) {
  if (req.exact !== "in") return;
  const c = await api("/compare?" + new URLSearchParams({ pair: req.pair, side: req.side, amount: req.amount }));
  const outL = req.side === "buy" ? baseL() : quoteL();
  const box = $("#swap-compare");
  if (box) box.innerHTML = `<p class="note">For comparison (a model): a pool spread across every price, with the same value and fee, would give ${fmt(c.flat.amountOut)} ${esc(outL)} against ${fmt(c.bintide.amountOut)} ${esc(outL)} here.</p>`;
}

// ------------------------------------------------------ markets and vesting

onSubmit("#market-form", (f) =>
  showSwap({ pair: state.pool.pairKey, side: f.get("side"), exact: "in", amount: toUnits(f.get("amount")).toString() }, "", "#market-quote"),
);

/** Markets and Vesting work on a pool whose base is a token, not ADA. */
function useTokenPool(tab) {
  const i = state.pools.findIndex((p) => p.pair.base.policy !== "");
  if (i < 0 || (tab !== "markets" && tab !== "vesting") || state.pool.pair.base.policy !== "") return;
  $("#pool").value = String(i);
  selectPool(i);
}

function showMarket(price) {
  if (state.pool.pair.base.policy === "") return;
  $("#market-odds").textContent = `${(Number(BigInt(price) / 1_000_000n) / 10_000).toFixed(1)}% YES`;
  $("#market-sub").textContent = `1 ${baseL()} costs ${fmtPrice(price)} ${quoteL()} in this pool`;
}

async function loadVesting() {
  const table = $("#vesting-table tbody");
  if (state.pool.pair.base.policy === "") {
    $("#vesting-hint").textContent = "Choose a token pool above: ADA cannot be locked here.";
    $("#vesting-totals").innerHTML = table.innerHTML = "";
    return;
  }
  $("#vesting-hint").textContent = `Locking ${baseL()}, the token of the ${state.pool.name} pool.`;
  const forPool = state.pool;
  const u = await api(`/unlocks/${state.pool.pairKey}`);
  if (state.pool !== forPool) return; // the pool changed while this loaded
  const unit = esc(baseL());
  $("#vesting-totals").innerHTML = `<dt>Still locked</dt><dd>${fmt(u.stillLocked)} ${unit}</dd><dt>Claimable now</dt><dd>${fmt(u.claimable)} ${unit}</dd><dt>Unlocking in 30 days</dt><dd>${fmt(u.unlocksIn30d)} ${unit}</dd>`;
  table.innerHTML = u.schedules.length
    ? u.schedules
        .map((x, i) => `<tr><td>${fmt(x.stillLocked)} ${unit}</td><td>${fmt(x.claimable)}</td><td>${new Date(x.endTime).toLocaleDateString()}</td><td>${BigInt(x.claimable) > 0n ? `<button class="secondary" data-claim="${i}">Claim</button>` : ""}</td></tr>`)
        .join("")
    : '<tr><td colspan="4" class="muted">No schedules yet.</td></tr>';
  table.querySelectorAll("[data-claim]").forEach((b) => {
    b.onclick = async () => {
      try {
        needWallet();
        const { utxo } = u.schedules[Number(b.dataset.claim)];
        const built = await api("/build/token-claim", { pair: state.pool.pairKey, txHash: utxo.txHash, outputIndex: String(utxo.outputIndex), address: state.address });
        await signAndSubmit(built, "claim", "Only the schedule's beneficiary can claim it.");
      } catch (e) {
        fail(e);
      }
    };
  });
}

onSubmit("#lock-form", async (f) => {
  needWallet();
  if (state.pool.pair.base.policy === "") throw new Error("choose a token pool above: ADA cannot be locked here");
  const amount = toUnits(f.get("amount"));
  const built = await api("/build/token-lock", { pair: state.pool.pairKey, amount: amount.toString(), days: f.get("days"), address: state.address });
  await signAndSubmit(built, "token lock", `You are locking ${fmt(amount)} ${baseL()}.`);
});

// ------------------------------------------------------ provide liquidity

/** What happens to a one-sided deposit, in plain words. */
function scenario(side, price) {
  const b = esc(baseL()), q = esc(quoteL()), p = `${fmtPrice(price)} ${q} per ${b}`;
  return side === "base"
    ? `Your ${b} is offered for sale at ${p}. If the price rises to it, you end up holding ${q}. If the price stays below or falls, you keep ${b}, which is then worth less in ${q}.`
    : `Your ${q} is offered to buy ${b} at ${p}. If the price falls to it, you end up holding ${b}. If it keeps falling, that ${b} is worth less than you paid.`;
}

async function showDeposit(box, body, side) {
  const q = await api("/quote?" + new URLSearchParams({ kind: "deposit", ...body }));
  if (!q.fillable) {
    $(box).innerHTML = `<p class="error">${esc(q.failure)}</p>`;
    return;
  }
  if (!q.binExists) {
    $(box).innerHTML = `<p class="notice">No one has opened that price level yet. Use a limit order at ${fmtPrice(q.price)} to open it.</p>`;
    return;
  }
  const amounts = [body.base !== "0" ? `${fmt(body.base)} ${baseL()}` : "", body.quote !== "0" ? `${fmt(body.quote)} ${quoteL()}` : ""].filter(Boolean).join(" + ");
  const id = box.slice(1) + "-go";
  $(box).innerHTML = `<dl class="kv">
      <dt>You add</dt><dd>${esc(amounts)}</dd>
      <dt>At price</dt><dd>${fmtPrice(q.price)} ${esc(quoteL())} per ${esc(baseL())}</dd>
      <dt>You earn</dt><dd>${(state.pool.feeBps / 100).toFixed(2)}% of trades that use your level, shared by its providers</dd>
      <dt>Network fee</dt><dd>shown by your wallet</dd>
    </dl>
    <p class="notice">${side ? scenario(side, q.price) : "You can lose value against simply holding if the price moves."}</p>
    ${goButton(id, "Sign and deposit")}`;
  onGo("#" + id, async () => {
    await signAndSubmit(await api("/build/deposit", { ...body, address: state.address }), "deposit", `You are adding ${amounts}. See it under My position.`);
    $(box).innerHTML = "";
  });
}

onSubmit("#earn-form", async (f) => {
  const side = f.get("token");
  const price = await api(`/price/${state.pool.pairKey}`);
  // ADA-side liquidity sits just above the price, the other token just below.
  const index = price.activeIndex + (side === "base" ? 1 : -1);
  const amount = toUnits(f.get("amount")).toString();
  await showDeposit("#deposit-quote", { pair: state.pool.pairKey, index: String(index), base: side === "base" ? amount : "0", quote: side === "quote" ? amount : "0" }, side);
});

onSubmit("#bin-form", (f) => {
  const base = toUnits(f.get("base")).toString(), quote = toUnits(f.get("quote")).toString();
  const side = base !== "0" && quote === "0" ? "base" : quote !== "0" && base === "0" ? "quote" : null;
  return showDeposit("#bin-quote", { pair: state.pool.pairKey, index: String(f.get("index")).trim(), base, quote }, side);
});

onSubmit("#limit-form", async (f) => {
  const body = { pair: state.pool.pairKey, side: f.get("side"), price: toPrice(f.get("price")).toString(), amount: toUnits(f.get("amount")).toString() };
  const q = await api("/quote?" + new URLSearchParams({ kind: "limit", ...body }));
  if (!q.fillable) {
    $("#limit-quote").innerHTML = `<p class="error">${esc(q.failure)}</p>`;
    return;
  }
  const side = body.side === "sell" ? "base" : "quote";
  $("#limit-quote").innerHTML = `<dl class="kv">
      <dt>You offer</dt><dd>${fmt(body.amount)} ${esc(side === "base" ? baseL() : quoteL())}</dd>
      <dt>At price</dt><dd>${fmtPrice(q.price)} ${esc(quoteL())} per ${esc(baseL())} (the nearest level)</dd>
      ${q.binExists ? "" : "<dt>Two steps</dt><dd>first open the price level (2 ADA stays with it), then deposit</dd>"}
    </dl>
    <p class="notice">${scenario(side, q.price)}</p>
    ${goButton("lim-go", q.binExists ? "Sign and place order" : "Sign step 1: open the level")}`;
  onGo("#lim-go", async () => {
    const r = await api("/build/limit", { ...body, address: state.address });
    await signAndSubmit(r, r.step === "addBin" ? "new price level" : "limit order");
    if (r.step === "addBin") status("Opening the price level. When it has landed, press the button again to place your order.", "ok");
    else $("#limit-quote").innerHTML = "";
  });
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
  const price = BigInt(p.activePrice);
  const baseValue = (BigInt(p.redeem.base) * price) / SCALE;
  const value = BigInt(p.valueInQuote);
  const share = value > 0n ? Number((baseValue * 100n) / value) : 0;
  state.position = p;
  let html = `<div class="cards">
      <div class="card"><h3>Current value</h3><div class="big">${fmt(value)} ${esc(quoteL())}</div><div class="muted">fees earned are included</div></div>
      <div class="card"><h3>What you hold now</h3><div class="big">${share}% ${esc(baseL())}</div><div class="muted">${fmt(p.redeem.base)} ${esc(baseL())} and ${fmt(p.redeem.quote)} ${esc(quoteL())}</div></div>
      <div class="card"><h3>Earning fees?</h3><div class="big">${p.inRange ? "Yes, in range" : "No, out of range"}</div><div class="muted">${p.inRange ? "trades are reaching your price levels" : "the price has moved away from your levels"}</div></div>
    </div>
    <h2>Your price levels</h2>
    <table><thead><tr><th>Price</th><th>${esc(baseL())}</th><th>${esc(quoteL())}</th><th></th></tr></thead><tbody>${p.bins
      .map((b) => `<tr><td>${fmtPrice(b.price)}</td><td>${fmt(b.base)}</td><td>${fmt(b.quote)}</td><td><button class="secondary" data-withdraw="${b.index}">Withdraw</button></td></tr>`)
      .join("")}</tbody></table>`;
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
  document.querySelectorAll("[data-withdraw]").forEach(
    (el) =>
      (el.onclick = async () => {
        const bin = p.bins.find((b) => String(b.index) === el.dataset.withdraw);
        if (!window.confirm(`Withdraw about ${fmt(bin.base)} ${baseL()} and ${fmt(bin.quote)} ${quoteL()} from this price level? Your wallet will ask you to sign.`)) return;
        try {
          needWallet();
          await signAndSubmit(await api("/build/withdraw", { poolId: state.pool.poolId, index: String(bin.index), shares: String(bin.shares), address: state.address }), "withdrawal");
        } catch (e) {
          fail(e);
        }
      }),
  );
  document.querySelectorAll("[data-settle]").forEach((b) => (b.onclick = () => coverAction("settle", b.dataset.settle)));
  document.querySelectorAll("[data-hold]").forEach((b) => (b.onclick = () => coverAction("hold", b.dataset.hold)));
}

onSubmit("#hold-form", (f) => {
  needWallet();
  const p = state.position;
  if (!p) throw new Error("this wallet has no position in this pool");
  const held = (toUnits(f.get("entryBase")) * BigInt(p.activePrice)) / SCALE + toUnits(f.get("entryQuote"));
  const diff = BigInt(p.valueInQuote) - held;
  $("#hold").innerHTML = `<dl class="kv"><dt>Your position now</dt><dd>${fmt(p.valueInQuote)} ${esc(quoteL())}</dd><dt>If you had just held</dt><dd>${fmt(held)} ${esc(quoteL())}</dd><dt>Difference</dt><dd>${diff >= 0n ? "+" : ""}${fmt(diff)} ${esc(quoteL())}</dd></dl>`;
});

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
      <dt>You pay now (premium, a model)</dt><dd>${fmt(q.premium)} ADA (${Number(q.rateBps) / 100}% of the cap)</dd>
      <dt>Width / distance</dt><dd>${q.widthBins} bin(s) / ${q.distanceBins} bin(s) from the price</dd>
      <dt>Cover pool utilisation after</dt><dd>${Number(q.utilisationBps) / 100}%</dd>
      <dt>Cover expires</dt><dd>${new Date(Number(q.termEnd)).toLocaleString()}</dd>
      <dt>Payout</dt><dd>${Number(q.coverBps) / 100}% of the shortfall above the deductible, at most ${fmt(q.cap)} ADA</dd>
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
  const forPool = state.pool;
  try {
    c = await api(`/cover/pool/${state.pool.pairKey}`);
    if (state.pool !== forPool) return;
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
    if (state.pool) useTokenPool(b.dataset.tab);
    history.replaceState(null, "", "#" + b.dataset.tab);
  }),
);
$("#pool").addEventListener("change", (e) => selectPool(Number(e.target.value)));
$("#connect").addEventListener("click", connect);

// Open a screen from the address, e.g. #markets.
const fromHash = () => document.querySelector(`nav button[data-tab="${location.hash.slice(1)}"]`)?.click();
addEventListener("hashchange", fromHash);
listWallets();
setTimeout(listWallets, 800); // wallets inject window.cardano after load
loadPools().then(fromHash).catch(fail);
listenEvents();
setInterval(() => state.pool && refresh(), 30_000);
