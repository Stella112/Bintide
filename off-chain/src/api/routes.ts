// The BinTide HTTP API: one route table that the server serves and the
// OpenAPI description is generated from (./openapi.ts), so the two cannot
// drift. Every handler calls the SDK's public actions; no route reaches into
// the contracts. Amounts and prices travel as decimal strings (they exceed
// JavaScript numbers); prices are scaled by 10^12, quote per base unit.

import { core } from "@meshsdk/core";

import { type BinTide, parsePair, splitPositionId, type Pair, type SwapRequest } from "../bintide/sdk.js";

export type ParamSpec = {
  name: string;
  in: "path" | "query";
  required: boolean;
  description: string;
  type: "string" | "integer";
  enum?: string[];
};

export type BodySpec = Record<string, { description: string; type: "string" | "integer"; required: boolean; enum?: string[] }>;

export type Route = {
  method: "GET" | "POST";
  /** OpenAPI path, `{name}` for a path parameter. */
  path: string;
  summary: string;
  params: ParamSpec[];
  body?: BodySpec;
  /** What the 200 response holds, in words. */
  returns: string;
  handler: (sdk: BinTide, input: Record<string, string>) => Promise<unknown>;
};

/** A client error: the request is wrong, not the server. */
export class BadRequest extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

// ------------------------------------------------------------- parsing

function str(input: Record<string, string>, name: string): string {
  const v = input[name];
  if (v === undefined || v === "") throw new BadRequest(`missing "${name}"`);
  return v;
}

/** A wallet address: bech32, or the hex bytes a CIP-30 wallet returns (converted to bech32). */
function address(input: Record<string, string>, name: string): string {
  const v = str(input, name);
  if (/^[0-9a-fA-F]+$/.test(v)) {
    try {
      return core.Address.fromBytes(v as never).toBech32();
    } catch {
      throw new BadRequest(`"${name}" is not an address`);
    }
  }
  return v;
}

function big(input: Record<string, string>, name: string, optional = false): bigint | undefined {
  const v = input[name];
  if (v === undefined || v === "") {
    if (optional) return undefined;
    throw new BadRequest(`missing "${name}"`);
  }
  if (!/^-?\d+$/.test(v)) throw new BadRequest(`"${name}" must be an integer, got "${v}"`);
  return BigInt(v);
}

function int(input: Record<string, string>, name: string, optional = false): number | undefined {
  const b = big(input, name, optional);
  return b === undefined ? undefined : Number(b);
}

function oneOf<T extends string>(input: Record<string, string>, name: string, values: readonly T[], fallback?: T): T {
  const v = input[name] ?? fallback;
  if (v === undefined) throw new BadRequest(`missing "${name}"`);
  if (!values.includes(v as T)) throw new BadRequest(`"${name}" must be one of ${values.join(", ")}`);
  return v as T;
}

function pair(input: Record<string, string>): Pair {
  try {
    return parsePair(str(input, "pair"));
  } catch (e) {
    throw new BadRequest((e as Error).message);
  }
}

function swapRequest(input: Record<string, string>): SwapRequest {
  const req: SwapRequest = {
    pair: pair(input),
    side: oneOf(input, "side", ["buy", "sell"] as const),
    amount: big(input, "amount")!,
    exact: oneOf(input, "exact", ["in", "out"] as const, "in"),
  };
  const slip = int(input, "slippageBps", true);
  const maxBins = int(input, "maxBins", true);
  if (slip !== undefined) req.slippageBps = slip;
  if (maxBins !== undefined) req.maxBins = maxBins;
  return req;
}

/** An unsigned transaction for the client's wallet to sign and submit. */
const unsigned = (b: { tx: string; txHash: string; fee: bigint }) => ({ tx: b.tx, txHash: b.txHash, fee: b.fee });

const PAIR: ParamSpec = {
  name: "pair",
  in: "path",
  required: true,
  type: "string",
  description: 'The pair as "<base unit>-<quote unit>"; ADA is "lovelace", a token is its policy id and hex name.',
};

const SWAP_PARAMS: ParamSpec[] = [
  { ...PAIR, in: "query" },
  { name: "side", in: "query", required: true, type: "string", enum: ["buy", "sell"], description: "buy: pay quote for base; sell: pay base for quote." },
  { name: "amount", in: "query", required: true, type: "string", description: "The input (exact=in) or output (exact=out), in the asset's smallest unit." },
  { name: "exact", in: "query", required: false, type: "string", enum: ["in", "out"], description: "Which side of the swap is exact (default in)." },
  { name: "slippageBps", in: "query", required: false, type: "integer", description: "Tolerance for rebuilding against moved state (default 50)." },
  { name: "maxBins", in: "query", required: false, type: "integer", description: "Refuse a quote that crosses more bins (default the pool's cap)." },
];

const COVER_PARAMS: ParamSpec[] = [
  { name: "positionId", in: "query", required: true, type: "string", description: "<pool id>:<owner address>." },
  { name: "termMs", in: "query", required: true, type: "string", description: "Cover term in ms." },
  { name: "cap", in: "query", required: true, type: "string", description: "Cover cap in lovelace." },
  { name: "coverBps", in: "query", required: false, type: "string", description: "Share of the shortfall paid, in bps (default 8000)." },
  { name: "deductible", in: "query", required: false, type: "string", description: "Lovelace of shortfall not paid (default 0)." },
];

function positionId(input: Record<string, string>): string {
  const id = str(input, "positionId");
  let pool: string, owner: string;
  try {
    [pool, owner] = splitPositionId(id);
  } catch (e) {
    throw new BadRequest((e as Error).message);
  }
  return `${pool}:${address({ owner }, "owner")}`;
}

async function coverQuote(sdk: BinTide, input: Record<string, string>) {
  const id = positionId(input);
  return sdk.quoteCover(id, big(input, "termMs")!, big(input, "cap")!, {
    coverBps: big(input, "coverBps", true),
    deductible: big(input, "deductible", true),
  });
}

const asBody = (params: ParamSpec[]): BodySpec =>
  Object.fromEntries(params.map((p) => [p.name, { description: p.description, type: p.type, required: p.required, ...(p.enum ? { enum: p.enum } : {}) }]));

const ADDRESS = { address: { description: "The wallet address that pays and receives the change (bech32).", type: "string" as const, required: true } };

// ------------------------------------------------------------- routes

export const routes: Route[] = [
  {
    method: "GET",
    path: "/pools",
    summary: "Discover pools, optionally for one pair",
    params: [{ ...PAIR, in: "query", required: false }],
    returns: "The registered pools found on chain: id, pair, active bin and price, fee, bin count, TESTNET FIXTURE labels.",
    handler: (sdk, input) => sdk.discoverPools(input.pair ? pair(input) : undefined),
  },
  {
    method: "GET",
    path: "/quote",
    summary: "Quote a swap, a deposit or a limit order",
    params: [
      { name: "kind", in: "query", required: false, type: "string", enum: ["swap", "deposit", "limit"], description: "What to quote (default swap)." },
      ...SWAP_PARAMS.map((p) => ({ ...p, required: false })),
      { name: "index", in: "query", required: false, type: "integer", description: "deposit: the bin index." },
      { name: "base", in: "query", required: false, type: "string", description: "deposit: base amount." },
      { name: "quote", in: "query", required: false, type: "string", description: "deposit: quote amount." },
      { name: "price", in: "query", required: false, type: "string", description: "limit: the limit price, scaled by 10^12." },
    ],
    returns:
      "swap: amounts, fee, minimum received, maximum paid, bins used, legs, the UTxOs it depends on, its validity window, and a failure reason when it cannot be filled. deposit and limit: bin, price, shares minted, whether the bin exists.",
    handler: async (sdk, input) => {
      const kind = oneOf(input, "kind", ["swap", "deposit", "limit"] as const, "swap");
      if (kind === "swap") return sdk.quoteSwap(swapRequest(input));
      if (kind === "deposit") return sdk.quoteDeposit(pair(input), int(input, "index")!, big(input, "base", true) ?? 0n, big(input, "quote", true) ?? 0n);
      return sdk.quoteLimitOrder({ pair: pair(input), side: oneOf(input, "side", ["buy", "sell"] as const), price: big(input, "price")!, amount: big(input, "amount")! });
    },
  },
  {
    method: "POST",
    path: "/build/swap",
    summary: "Build an unsigned swap",
    params: [],
    body: { ...asBody(SWAP_PARAMS), ...ADDRESS },
    returns: "The quote it was built from and the unsigned transaction (CBOR hex), its hash and fee. Valid until the quote's validUntil.",
    handler: async (sdk, input) => {
      const quote = await sdk.quoteSwap(swapRequest(input));
      if (!quote.fillable) throw new BadRequest(quote.failure ?? "the swap cannot be filled", 422);
      return { quote, ...unsigned(await sdk.buildSwap(quote, address(input, "address"))) };
    },
  },
  {
    method: "POST",
    path: "/build/deposit",
    summary: "Build an unsigned deposit into one bin",
    params: [],
    body: {
      pair: { description: PAIR.description, type: "string", required: true },
      index: { description: "The bin index.", type: "integer", required: true },
      base: { description: "Base amount (bins at or above the price).", type: "string", required: false },
      quote: { description: "Quote amount (bins at or below the price).", type: "string", required: false },
      ...ADDRESS,
    },
    returns: "The deposit quote and the unsigned transaction.",
    handler: async (sdk, input) => {
      const q = await sdk.quoteDeposit(pair(input), int(input, "index")!, big(input, "base", true) ?? 0n, big(input, "quote", true) ?? 0n);
      if (!q.fillable) throw new BadRequest(q.failure ?? "the deposit cannot be made", 422);
      if (!q.binExists) throw new BadRequest(`bin ${q.index} does not exist yet: place a limit order to create it`, 422);
      return { quote: q, ...unsigned(await sdk.buildDeposit(q, address(input, "address"))) };
    },
  },
  {
    method: "POST",
    path: "/build/limit",
    summary: "Build an unsigned limit order (a one-sided deposit away from the price)",
    params: [],
    body: {
      pair: { description: PAIR.description, type: "string", required: true },
      side: { description: "sell: offer base at or above price; buy: offer quote at or below it.", type: "string", required: true, enum: ["buy", "sell"] },
      price: { description: "The limit price, scaled by 10^12.", type: "string", required: true },
      amount: { description: "Base to sell or quote to spend.", type: "string", required: true },
      ...ADDRESS,
    },
    returns:
      'The order quote, the step ("addBin" when the bin must be created first, then call again; else "deposit") and the unsigned transaction.',
    handler: async (sdk, input) => {
      const q = await sdk.quoteLimitOrder({ pair: pair(input), side: oneOf(input, "side", ["buy", "sell"] as const), price: big(input, "price")!, amount: big(input, "amount")! });
      if (!q.fillable) throw new BadRequest(q.failure ?? "the order cannot be placed", 422);
      const { step, built } = await sdk.buildLimitOrder(q, address(input, "address"));
      return { quote: q, step, ...unsigned(built) };
    },
  },
  {
    method: "GET",
    path: "/price/{pair}",
    summary: "The pool's own price signals",
    params: [PAIR],
    returns:
      "The active bin's price and the pool's price observation (last price, cumulative time-weighted price, depth near the price, age, stale flag). Evidence about this pool only, not a universal oracle.",
    handler: (sdk, input) => sdk.getPrice(pair(input)),
  },
  {
    method: "GET",
    path: "/depth/{pair}",
    summary: "Liquidity per bin, and executable quotes for a size",
    params: [PAIR, { name: "size", in: "query", required: false, type: "string", description: "Base amount to quote buying and selling." }],
    returns: "Each bin with liquidity (index, price, base, quote, side), the totals, and with size the buy and sell quotes.",
    handler: (sdk, input) => sdk.getPoolDepth(pair(input), big(input, "size", true)),
  },
  {
    method: "GET",
    path: "/positions/{owner}",
    summary: "The positions an address holds",
    params: [{ name: "owner", in: "path", required: true, type: "string", description: "A wallet address (bech32)." }],
    returns: "One position per pool: bins and shares, redemption amounts and value, in-range flag, observation age, and warnings listed one by one.",
    handler: (sdk, input) => sdk.getPositions(address(input, "owner")),
  },
  {
    method: "GET",
    path: "/cover/quote",
    summary: "Quote on-chain parametric cover for a position",
    params: COVER_PARAMS,
    returns:
      "The cover quote: bins and shares covered, entry amounts, cap, cover percentage, deductible, term end, the premium the contract requires (a model, not an actuarial rate), utilisation, and the validity window.",
    handler: async (sdk, input) => coverQuote(sdk, input),
  },
  {
    method: "POST",
    path: "/build/cover",
    summary: "Build an unsigned cover purchase for a position",
    params: [],
    body: asBody(COVER_PARAMS),
    returns: "The cover quote and the unsigned transaction that locks the shares and pays the premium. The owner's wallet signs it.",
    handler: async (sdk, input) => {
      const q = await coverQuote(sdk, input);
      if (!q.fillable) throw new BadRequest(q.failure ?? "the cover cannot be bought", 422);
      return { quote: q, ...unsigned(await sdk.buildCoveredPosition(q, splitPositionId(positionId(input))[1])) };
    },
  },
  {
    method: "POST",
    path: "/build/settle",
    summary: "Build an unsigned cover settlement at the latest TESTNET FIXTURE price",
    params: [],
    body: {
      poolId: { description: "The pool id.", type: "string", required: true },
      policy: { description: "The policy NFT's asset name (hex).", type: "string", required: true },
      ...ADDRESS,
    },
    returns:
      "The payout, hold and redemption values (lovelace) and the unsigned transaction. Before the term the owner's wallet must pay and sign; after it anyone may, and the payout still goes to the owner. Refused (422) while the divergence rule holds the payout.",
    handler: async (sdk, input) => {
      try {
        const r = await sdk.buildSettle(str(input, "poolId"), str(input, "policy"), address(input, "address"));
        return { payout: r.payout, hold: r.hold, redeem: r.redeem, ...unsigned(r.built) };
      } catch (e) {
        if (/held by the divergence rule|not found/.test((e as Error).message)) throw new BadRequest((e as Error).message, 422);
        throw e;
      }
    },
  },
  {
    method: "POST",
    path: "/build/hold",
    summary: "Build an unsigned hold: moves a policy to Held while the divergence rule blocks its payout",
    params: [],
    body: {
      poolId: { description: "The pool id.", type: "string", required: true },
      policy: { description: "The policy NFT's asset name (hex).", type: "string", required: true },
      ...ADDRESS,
    },
    returns: "The unsigned transaction.",
    handler: async (sdk, input) => unsigned(await sdk.buildHold(str(input, "poolId"), str(input, "policy"), address(input, "address"))),
  },
  {
    method: "POST",
    path: "/submit",
    summary: "Submit a transaction with the witness set a browser wallet returned",
    params: [],
    body: {
      tx: { description: "The unsigned transaction a build route returned (CBOR hex).", type: "string", required: true },
      witness: { description: "The witness set from the wallet's CIP-30 signTx(tx, true) (CBOR hex).", type: "string", required: true },
    },
    returns: "The submitted transaction's hash. The server adds the witnesses; it never holds a key.",
    handler: async (sdk, input) => {
      try {
        return { txHash: await sdk.submitSigned(str(input, "tx"), [str(input, "witness")]) };
      } catch (e) {
        throw new BadRequest(`submission refused: ${(e as Error)?.message ?? JSON.stringify(e)}`, 422);
      }
    },
  },
  {
    method: "GET",
    path: "/simulate",
    summary: "A position's value at several prices (a model)",
    params: [
      { name: "positionId", in: "query", required: true, type: "string", description: "<pool id>:<owner address>." },
      { name: "prices", in: "query", required: true, type: "string", description: "Comma-separated prices, quote per base scaled by 10^12." },
      { name: "entryBase", in: "query", required: false, type: "string", description: "Base deposited, for the hold value." },
      { name: "entryQuote", in: "query", required: false, type: "string", description: "Quote deposited, for the hold value." },
    ],
    returns: "For each price: base and quote the position would hold, its value in quote, and with an entry the hold value. Each bin converts at its own price; future fees and other providers are ignored.",
    handler: async (sdk, input) => {
      const prices = str(input, "prices").split(",").map((p) => {
        if (!/^\d+$/.test(p.trim())) throw new BadRequest(`"prices" must be integers, got "${p}"`);
        return BigInt(p.trim());
      });
      const eb = big(input, "entryBase", true);
      const eq = big(input, "entryQuote", true);
      return sdk.simulatePosition(positionId(input), prices, eb !== undefined || eq !== undefined ? { base: eb ?? 0n, quote: eq ?? 0n } : undefined);
    },
  },
  {
    method: "GET",
    path: "/cover/pool/{pair}",
    summary: "The cover pool's solvency",
    params: [PAIR],
    returns: "Underwriter capital, reserved liabilities, available capacity, utilisation, the total cover cap and what can be withdrawn now.",
    handler: async (sdk, input) => {
      try {
        return await sdk.getCoverPool(pair(input));
      } catch (e) {
        if (/has no Range Cover/.test((e as Error).message)) throw new BadRequest((e as Error).message, 404);
        throw e;
      }
    },
  },
];

/** JSON with bigints as decimal strings. */
export function toJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
}

/** Match a request to a route; path parameters are returned by name. */
export function match(method: string, pathname: string): { route: Route; params: Record<string, string> } | null {
  const segs = pathname.split("/").filter(Boolean);
  for (const route of routes) {
    if (route.method !== method) continue;
    const pattern = route.path.split("/").filter(Boolean);
    if (pattern.length !== segs.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < pattern.length; i++) {
      const p = pattern[i]!;
      if (p.startsWith("{")) params[p.slice(1, -1)] = decodeURIComponent(segs[i]!);
      else if (p !== segs[i]) ok = false;
    }
    if (ok) return { route, params };
  }
  return null;
}
