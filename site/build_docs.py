"""Writes docs.html. The HTTP reference comes from ../off-chain/openapi.json,
which is generated from the server's routes, so the two cannot drift apart.

    python build_docs.py
"""

import html
import json
import pathlib

here = pathlib.Path(__file__).parent
api = json.loads((here / "../off-chain/openapi.json").read_text(encoding="utf-8"))
e = html.escape

GROUPS = [
    ("Read the market", ["/pools", "/price/{pair}", "/depth/{pair}", "/quote", "/compare", "/stats/{pair}"]),
    ("Trade and provide liquidity", ["/build/swap", "/build/deposit", "/build/withdraw", "/build/limit"]),
    ("Positions", ["/positions/{owner}", "/simulate", "/alerts/{owner}", "/rebalance"]),
    ("Range Cover", ["/cover/quote", "/build/cover", "/build/settle", "/build/hold", "/cover/pool/{pair}"]),
    ("Checkout", ["/checkout/quote", "/build/checkout"]),
    ("Token unlocks", ["/unlocks/{pair}", "/build/token-lock", "/build/token-claim"]),
    ("Submit and follow", ["/submit", "/events", "/webhooks", "/webhooks/{id}"]),
]


def rows(op):
    out = []
    for p in op.get("parameters", []):
        out.append((p["name"], p["in"], p.get("required", False), p.get("schema", {}), p.get("description", "")))
    body = op.get("requestBody", {}).get("content", {}).get("application/json", {}).get("schema", {})
    for name, s in body.get("properties", {}).items():
        out.append((name, "body", name in body.get("required", []), s, s.get("description", "")))
    return out


def endpoint(path, method, op):
    anchor = f"{method}-{path}".strip("/").replace("/", "-").replace("{", "").replace("}", "")
    out = [f'<div class="ep" id="{anchor}"><h3><span class="m {method}">{method.upper()}</span> <code>{e(path)}</code></h3><p>{e(op.get("summary", ""))}</p>']
    params = rows(op)
    if params:
        out.append("<table><tr><th>Name</th><th>Where</th><th>Required</th><th>Meaning</th></tr>")
        for name, where, req, schema, desc in params:
            values = " One of: " + ", ".join(schema["enum"]) + "." if "enum" in schema else ""
            out.append(f"<tr><td><code>{e(name)}</code></td><td>{where}</td><td>{'yes' if req else 'no'}</td><td>{e(desc + values)}</td></tr>")
        out.append("</table>")
    ok = op.get("responses", {}).get("200", {}).get("description")
    if ok:
        out.append(f'<p class="ret"><strong>Returns:</strong> {e(ok)}</p>')
    out.append("</div>")
    return "".join(out)


listed = {p for _, paths in GROUPS for p in paths}
missing = set(api["paths"]) - listed
if missing:
    raise SystemExit(f"routes not placed in a group: {sorted(missing)}")

reference, toc = [], []
for title, paths in GROUPS:
    slug = title.lower().replace(" ", "-")
    toc.append(f'<a class="sub" href="#{slug}">{e(title)}</a>')
    reference.append(f'<h2 id="{slug}">{e(title)}</h2>')
    for path in paths:
        for method, op in api["paths"].get(path, {}).items():
            reference.append(endpoint(path, method, op))

GUIDE = """
<h1>Developer documentation</h1>
<p class="lede">Add BinTide swaps, liquidity and cover to your own app. There are two ways in: an HTTP API for any language, and a TypeScript SDK.</p>
<p class="warnbox">Test network only (Cardano preprod). Nothing is audited. Test tokens and the price feed are <strong>TESTNET FIXTURE</strong>s. BinTide is not hosted for you: you run the API yourself.</p>

<h2 id="words">Words used here</h2>
<table>
<tr><th>Word</th><th>Meaning</th></tr>
<tr><td>Bin</td><td>One price level of a pool. It holds its own reserves, at a fixed price.</td></tr>
<tr><td>Pair</td><td>The two assets of a pool: a base and a quote. Order matters. Written <code>lovelace-&lt;policy&gt;&lt;name&gt;</code> in the API.</td></tr>
<tr><td>Position</td><td>The share tokens one address holds in one pool. Its id is <code>&lt;pool id&gt;:&lt;address&gt;</code>.</td></tr>
<tr><td>Quote</td><td>A preview of an action. It expires, and depends on particular bins.</td></tr>
<tr><td>Unsigned transaction</td><td>What every build returns. The user's wallet signs it. The server holds no keys.</td></tr>
</table>

<h2 id="run">Run it</h2>
<ol>
<li>Clone <a href="https://github.com/Stella112/Bintide">the repository</a>. You need Node.js, <a href="https://just.systems">just</a> and Aiken.</li>
<li>For preprod, put a <a href="https://demeter.run">Demeter</a> key in <code>off-chain/.env.local</code> as <code>DEMETER_API_KEY=</code> and set <code>CARDANO_NETWORK=preprod</code> in <code>.env</code>.</li>
<li>Build, then start the app and API:</li>
</ol>
<pre>just build
just frontend</pre>
<p>The app is at <code>http://localhost:8787</code> and the API is on the same address. The machine-readable description is at <code>/openapi.json</code>. The pools served are those in <code>off-chain/pools.json</code>.</p>

<h2 id="units">Amounts, prices, errors</h2>
<ul>
<li><strong>Amounts</strong> are whole numbers as strings, in the asset's smallest unit. 1 ADA is <code>"1000000"</code> (lovelace). The demo tokens use 6 decimals too.</li>
<li><strong>Prices</strong> are quote per base, multiplied by 10<sup>12</sup>. A price of 0.40 is <code>"400000000000"</code>.</li>
<li><strong>Times</strong> are POSIX milliseconds.</li>
<li><strong>Errors</strong> are <code>{"error": "what went wrong"}</code>: 400 for a bad request, 404 for an unknown route, 422 when the action cannot be done (for example a swap that cannot be filled), 500 otherwise.</li>
</ul>

<h2 id="flow">Your first swap</h2>
<p>Every action follows the same four steps: <strong>quote, build, sign, submit</strong>.</p>
<h3>1. Find the pool</h3>
<pre>curl http://localhost:8787/pools</pre>
<p>Take <code>pairKey</code> from the result.</p>
<h3>2. Quote</h3>
<pre>curl "http://localhost:8787/quote?kind=swap&amp;pair=PAIR_KEY&amp;side=buy&amp;amount=5000000"</pre>
<p><code>side=buy</code> pays the quote asset for the base asset. Show <code>amountOut</code>, <code>minReceived</code>, <code>fee</code> and <code>validUntil</code> to your user.</p>
<h3>3. Build and sign, 4. submit (in a browser, with a CIP-30 wallet)</h3>
<pre>const wallet = await window.cardano.eternl.enable();   // any CIP-30 wallet
const address = await wallet.getChangeAddress();

const post = (path, body) =&gt;
  fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    .then(async (r) =&gt; { const d = await r.json(); if (!r.ok) throw new Error(d.error); return d; });

const built = await post("/build/swap", { pair, side: "buy", amount: "5000000", address });
const witness = await wallet.signTx(built.tx, true);
const { txHash } = await post("/submit", { tx: built.tx, witness });</pre>
<p>Call these from a page served by the API itself, or through your own server.</p>

<h2 id="sdk">TypeScript SDK</h2>
<p>The SDK is the <code>off-chain</code> package of the repository (<code>bintide-off-chain</code>). It is not published to npm: build it with <code>just build</code> and depend on the folder.</p>
<pre>import { readFileSync } from "node:fs";
import { BinTide } from "bintide-off-chain";
import { createProvider, loadEnv, resolveNetwork } from "bintide-off-chain/node";

const loaded = loadEnv(undefined, false);              // reads .env, no wallet needed
if (!loaded.ok) throw new Error(loaded.missing.join(", "));
const provider = createProvider(loaded.env.provider);
const network = await resolveNetwork(loaded.env, provider);
const pools = JSON.parse(readFileSync("pools.json", "utf8"));

const sdk = new BinTide({ provider, network, pools });
const [pool] = await sdk.discoverPools();

const quote = await sdk.quoteSwap({ pair: pool.pair, side: "buy", amount: 5_000_000n });
if (!quote.fillable) throw new Error(quote.failure);
const built = await sdk.buildSwap(quote, userAddress);  // unsigned</pre>
<table>
<tr><th>You want to</th><th>Call</th></tr>
<tr><td>List pools</td><td><code>discoverPools(pair?)</code></td></tr>
<tr><td>Read depth and price</td><td><code>getPoolDepth(pair, size?)</code>, <code>getPrice(pair)</code></td></tr>
<tr><td>Swap</td><td><code>quoteSwap(request)</code>, <code>buildSwap(quote, payer)</code></td></tr>
<tr><td>Add liquidity or a limit order</td><td><code>quoteDeposit</code>, <code>buildDeposit</code>, <code>quoteLimitOrder</code>, <code>buildLimitOrder</code></td></tr>
<tr><td>Withdraw</td><td><code>buildWithdraw(poolId, binIndex, shares, payer)</code></td></tr>
<tr><td>Look up a position</td><td><code>getPositions(owner)</code>, <code>getPosition(id, entry?)</code>, <code>simulatePosition(id, prices)</code></td></tr>
<tr><td>Buy and settle cover</td><td><code>quoteCover(id, termMs, cap)</code>, <code>buildCoveredPosition(quote, payer)</code>, <code>buildSettle</code></td></tr>
<tr><td>Take a payment</td><td><code>quoteCheckout(pair, "quote", amount)</code>, <code>buildCheckout(quote, payer, recipient)</code></td></tr>
</table>
<p>Working examples in the repository, each using only the public SDK: a prediction market, a lender, a token launch and a treasury client, in <a href="https://github.com/Stella112/Bintide/tree/master/off-chain/demo-client"><code>off-chain/demo-client</code></a>.</p>

<h2 id="agents">AI agents (MCP)</h2>
<p>The API is also a <a href="https://modelcontextprotocol.io">Model Context Protocol</a> server, so an agent that speaks MCP over HTTP can use it. The address is <code>https://bintide-app.vercel.app/mcp</code>, or <code>http://localhost:8787/mcp</code> when you run it yourself. There is one tool per API operation, such as <code>get_pools</code>, <code>get_quote</code> and <code>post_build_swap</code>.</p>
<p>Add it in your agent's MCP settings as a remote (HTTP) server with that address. Build tools return <strong>unsigned</strong> transactions: the agent cannot sign or move funds, and there is no submit, webhook or live-event tool.</p>

<h2 id="onchain">From your own contract</h2>
<p>An Aiken contract can require that a transaction really traded or paid, using <code>bintide/interface</code>:</p>
<pre>expect interface.swapped_at_least(tx, pool_id, swap_hash, token_policy, token_name, 4_200_000_000)
expect interface.paid_at_least(tx, supplier, token_policy, token_name, 4_200_000_000)</pre>

<h2 id="reference">HTTP reference</h2>
<p>Generated from the server's own route table. Webhooks are off unless the server starts with <code>BINTIDE_WEBHOOKS=on</code>; each delivery is signed with HMAC-SHA256 of the body, using the secret returned when you register.</p>
"""

CSS = """
:root{--ink:#14261f;--soft:#5d665c;--line:#ddd3bd;--green:#1f6f54;--clay:#c8582c;--paper:#f7f2e8;--panel:#fffdf8}
*{box-sizing:border-box}html{scroll-behavior:smooth}
body{margin:0;font:16px/1.6 "Work Sans",system-ui,sans-serif;color:var(--ink);background:var(--paper)}
a{color:var(--green)}
header{position:sticky;top:0;z-index:5;display:flex;gap:18px;align-items:center;padding:12px 22px;background:var(--panel);border-bottom:1px solid var(--line)}
header b{letter-spacing:1px}header a{font-weight:600;text-decoration:none;font-size:14px}header .sp{flex:1}
.wrap{display:grid;grid-template-columns:230px minmax(0,780px);gap:40px;max-width:1100px;margin:0 auto;padding:24px 22px 80px}
aside{position:sticky;top:70px;align-self:start;display:flex;flex-direction:column;gap:6px;font-size:14px}
aside a{text-decoration:none;color:var(--ink);font-weight:600}aside a.sub{padding-left:12px;font-weight:400;color:var(--soft)}
@media (max-width:860px){.wrap{display:block}aside{position:static;margin-bottom:24px}}
h1,h2{font-family:Fraunces,Georgia,serif;line-height:1.15}h1{font-size:40px;margin:8px 0}h2{font-size:28px;margin:44px 0 10px;border-top:1px solid var(--line);padding-top:24px}
h3{font-size:17px;margin:22px 0 6px}.lede{color:var(--soft);font-size:18px}
pre{background:var(--ink);color:#e9efe6;border-radius:10px;padding:14px 16px;overflow-x:auto;font-size:13.5px;line-height:1.5}
code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.9em;overflow-wrap:anywhere}
table{border-collapse:collapse;width:100%;background:var(--panel);font-size:14px;margin:10px 0;display:block;overflow-x:auto}
th,td{border:1px solid var(--line);padding:7px 10px;text-align:left;vertical-align:top}
.warnbox{background:#fff4d6;border:1px solid #f0d88a;border-radius:10px;padding:12px 14px}
.ep{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:4px 16px 12px;margin:14px 0}
.m{font-size:12px;font-weight:800;border-radius:6px;padding:3px 8px;background:var(--green);color:#fff}
.m.post{background:var(--clay)}.m.delete{background:#8a2d12}.ret{font-size:14px;color:var(--soft)}
"""

nav = "".join(f'<a href="#{i}">{t}</a>' for i, t in [("words", "Words used here"), ("run", "Run it"), ("units", "Amounts and errors"), ("flow", "Your first swap"), ("sdk", "TypeScript SDK"), ("agents", "AI agents (MCP)"), ("onchain", "From your contract"), ("reference", "HTTP reference")])

page = f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>BinTide developer documentation</title>
<link href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,600..700&family=Work+Sans:wght@400..800&display=swap" rel="stylesheet">
<style>{CSS}</style></head><body>
<header><b>BINTIDE</b><span>Developer docs</span><span class="sp"></span><a href="/">Overview</a><a href="https://github.com/Stella112/Bintide">GitHub</a></header>
<div class="wrap"><aside>{nav}{''.join(toc)}</aside><main>{GUIDE}{''.join(reference)}</main></div>
</body></html>
"""
(here / "docs.html").write_text(page, encoding="utf-8", newline="\n")
print("wrote docs.html:", sum(len(v) for v in api["paths"].values()), "operations")
