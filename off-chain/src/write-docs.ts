// `just write-docs`: copy the real deployment output into the docs, so no
// address, policy id or transaction hash is typed by hand.
//
//   deployment.json (from `just deploy`)   -> README.md, between the
//                                             deployment markers
//   demo-run.json   (from `just demo-run`) -> docs/DEMO.md

import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { type Deployment } from "./deploy-demo.js";

const ROOT = new URL("../../", import.meta.url);
const START = "<!-- deployment:start (written by `just -f off-chain/Justfile write-docs` from off-chain/deployment.json) -->";
const END = "<!-- deployment:end -->";

const ref = (r: { txHash: string; outputIndex: number }) => `\`${r.txHash}#${r.outputIndex}\``;
const code = (s: string) => `\`${s}\``;

function deploymentSection(d: Deployment): string {
  const rows: [string, string][] = [
    ["Network", d.network],
    ["Deployed", d.deployedAt],
    ["Deploying wallet", code(d.wallet)],
    ["Settings (pause flag) address", code(d.settings.address)],
    ["Settings NFT policy id", code(d.settings.policyId)],
    ["Settings launch tx", code(d.settings.launchTx)],
    ["tUSD (TESTNET FIXTURE) unit", code(d.tokens.tUSD)],
    ["tYES (TESTNET FIXTURE) unit", code(d.tokens.tYES)],
    ["Fixture token mint tx", code(d.tokens.mintTx)],
  ];
  for (const p of d.pools) {
    rows.push([`${p.name}: pool id (beacon and share policy id)`, code(p.poolId)]);
    rows.push([`${p.name}: bin address`, code(p.address)]);
    rows.push([`${p.name}: swap script hash (withdraw-zero)`, code(p.swapScriptHash)]);
    rows.push([`${p.name}: reference scripts`, `policy ${ref(p.refScripts.policy)}, spend ${ref(p.refScripts.spend)}, swap ${ref(p.refScripts.swap)}`]);
    rows.push([`${p.name}: create tx`, code(p.txs.createPool ?? "")]);
    if (p.observation) {
      rows.push([`${p.name}: observation script hash`, code(p.observation.scriptHash)]);
      rows.push([`${p.name}: observation address`, code(p.observation.address)]);
    }
    if (p.cover) {
      rows.push([`${p.name}: Range Cover script hash (cover pool, underwriter share and policy NFT policy id)`, code(p.cover.scriptHash)]);
      rows.push([`${p.name}: Range Cover address`, code(p.cover.address)]);
      rows.push([`${p.name}: TESTNET FIXTURE price feed public key`, code(p.cover.feedKey)]);
      rows.push([`${p.name}: TESTNET FIXTURE price feed address`, code(p.cover.feedAddress)]);
      rows.push([`${p.name}: cover pool create and first underwriter deposit txs`, `${code(p.cover.createTx)}, ${code(p.cover.depositTx)}`]);
    }
  }
  return [
    START,
    "",
    `Copied from \`off-chain/deployment.json\`, the output of \`just -f off-chain/Justfile deploy\`. Every transaction of the deployment is listed there. tUSD, tYES and the price feed are TESTNET FIXTUREs minted and signed by this project.`,
    "",
    "| What | Value |",
    "|---|---|",
    ...rows.map(([k, v]) => `| ${k} | ${v} |`),
    "",
    END,
  ].join("\n");
}

function demoDoc(run: { network: string; address: string; steps: { step: string; txHash: string; detail: string }[] }): string {
  return [
    "# BinTide demo run",
    "",
    `Written by \`just -f off-chain/Justfile write-docs\` from \`off-chain/demo-run.json\`, the output of \`just -f off-chain/Justfile demo-run\` on ${run.network}, from the wallet \`${run.address}\`. Each transaction was built through the SDK's public actions (the prediction-market trade through the demo client), signed by that wallet and confirmed on chain before the next step.`,
    "",
    "tUSD, tYES and the price feed are TESTNET FIXTUREs. Range Cover is on-chain parametric cover: it pays a formula; it is not insurance and is not audited.",
    "",
    "| # | Step | Transaction | What happened |",
    "|---|---|---|---|",
    ...run.steps.map((s, i) => `| ${i + 1} | ${s.step} | \`${s.txHash}\` | ${s.detail} |`),
    "",
  ].join("\n");
}

function main() {
  if (!existsSync("deployment.json")) throw new Error("deployment.json not found: run `just deploy` first");
  const d = JSON.parse(readFileSync("deployment.json", "utf8")) as Deployment;
  const readmePath = new URL("README.md", ROOT);
  const readme = readFileSync(readmePath, "utf8");
  const a = readme.indexOf("<!-- deployment:start");
  const b = readme.indexOf(END);
  if (a < 0 || b < a) throw new Error("README.md has no deployment markers");
  writeFileSync(readmePath, readme.slice(0, a) + deploymentSection(d) + readme.slice(b + END.length));
  console.log("README.md: deployment table written");
  if (existsSync("demo-run.json")) {
    writeFileSync(new URL("docs/DEMO.md", ROOT), demoDoc(JSON.parse(readFileSync("demo-run.json", "utf8"))));
    console.log("docs/DEMO.md written");
  }
}

main();
