// Indexer watchdog for the ephemeral devnet (see docs/MEASUREMENTS.md,
// "Devnet reliability"). Yaci Store, the devnet's indexer, sometimes stops
// fetching blocks after its epoch-boundary jobs while the node keeps forging;
// every test then waits for a chain that, to it, has stopped. Restarting the
// store resumes it from its saved cursor within seconds (measured 13 Dec 2026:
// stuck at block 1808 for 6 minutes, at the node's tip 2182 one probe after a
// restart).
//
// Every 20 s this compares the node's tip with the indexer's latest block. If
// the indexer trails by more than 20 blocks on two checks in a row, it
// restarts the store with the same command line and working directory, writes
// the new PID to the file given as argv[2] (the teardown kills it), and says
// so on stdout. It changes nothing else, and no test.
//
// Usage: node scripts/indexer-watchdog.mjs <pidfile>
import { execFileSync, spawn } from "node:child_process";
import { readFileSync, readlinkSync, writeFileSync } from "node:fs";

const pidFile = process.argv[2];
const API = "http://localhost:8080/api/v1/blocks/latest";
const ADMIN = "http://localhost:10000/local-cluster/api/admin/devnet/tip";
const LAG = 20;
let behind = 0;

const json = async (url) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json();
};

function storePids() {
  try {
    return execFileSync("pgrep", ["-f", "yaci-store"], { encoding: "utf8" })
      .split("\n")
      .map(Number)
      .filter((p) => p && p !== process.pid);
  } catch {
    return [];
  }
}

async function restartStore(height, tip) {
  const [pid] = storePids();
  if (!pid) return console.log(`indexer-watchdog: indexer at block ${height}, node at ${tip}; no Yaci Store process found`);
  let argv, cwd;
  try {
    argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
    cwd = readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    return console.log("indexer-watchdog: cannot read the store's command line (no /proc); not restarting");
  }
  process.kill(pid, "SIGTERM");
  await new Promise((r) => setTimeout(r, 5000));
  const child = spawn(argv[0], argv.slice(1), { cwd, detached: true, stdio: "ignore" });
  child.unref();
  if (pidFile) writeFileSync(pidFile, String(child.pid));
  console.log(`indexer-watchdog: indexer stuck at block ${height} while the node is at ${tip}; restarted Yaci Store (pid ${child.pid})`);
}

async function check() {
  try {
    const [block, admin] = await Promise.all([json(API), json(ADMIN)]);
    const tip = admin.tips?.find((t) => t.nodeName === "node-1")?.blockNumber;
    if (Number.isInteger(tip) && Number.isInteger(block.height) && tip - block.height > LAG) {
      behind += 1;
      if (behind >= 2) {
        behind = 0;
        await restartStore(block.height, tip);
      }
    } else {
      behind = 0;
    }
  } catch {
    // The devnet may be starting or stopping; try again next time.
  }
  setTimeout(check, 20_000);
}

check();
