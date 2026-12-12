// The demo client's import rule: its code may import only the SDK's public
// package entry, "bintide-off-chain". Its tests may also use vitest and Node
// built-ins. Anything else, such as a path into the SDK's source, fails here.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const dir = new URL(".", import.meta.url);
const specifiersOf = (source: string) =>
  [...source.matchAll(/(?:import|export)[^;]*?from\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g)].map(
    (m) => m[1] ?? m[2]!,
  );
const specifiers = (file: string) => specifiersOf(readFileSync(new URL(file, dir), "utf8"));

describe("demo client import boundary", () => {
  const files = readdirSync(dir).filter((f) => f.endsWith(".ts"));

  it("has code to check", () => {
    expect(files).toContain("market.ts");
  });

  for (const f of files) {
    it(`${f} imports only the SDK's public entry`, () => {
      const allowed = (s: string) =>
        s === "bintide-off-chain" || (f.endsWith(".test.ts") && (s === "vitest" || s.startsWith("node:")));
      expect(specifiers(f).filter((s) => !allowed(s))).toEqual([]);
    });
  }

  it("sees every form of import, so a reach into the SDK's source is caught", () => {
    // A sample of forbidden imports, kept in a text file so this file stays clean.
    const source = readFileSync(new URL("bad-imports.fixture.txt", dir), "utf8");
    expect(specifiersOf(source)).toEqual(["../src/bintide/pool.js", "../src/bintide/pool.js", "../src/contract.js", "../src/node.js"]);
  });
});
