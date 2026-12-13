// Assembles .host/, the folder deployed to Vercel: the built server, the web
// files and the preprod pool registry. No secret is copied into it.
//
//   npm run build && node scripts/prepare-host.mjs
//   cd .host && vercel deploy --prod

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

for (const need of ["dist/api/server.js", "pools.json"]) {
  if (!existsSync(need)) throw new Error(`${need} is missing: build and deploy first`);
}

// Keep .host/.vercel (the project link) across runs.
for (const stale of ["dist", "web", "api"]) rmSync(`.host/${stale}`, { recursive: true, force: true });
mkdirSync(".host/api", { recursive: true });
cpSync("dist", ".host/dist", { recursive: true });
cpSync("web", ".host/web", { recursive: true });
cpSync("pools.json", ".host/pools.json");
cpSync("host/index.mjs", ".host/api/index.mjs");
if (existsSync("package-lock.json")) cpSync("package-lock.json", ".host/package-lock.json");

const { name, version, type, engines, dependencies, devDependencies } = JSON.parse(readFileSync("package.json", "utf8"));
writeFileSync(".host/package.json", JSON.stringify({ name, version, private: true, type, engines, dependencies, devDependencies }, null, 2));
writeFileSync(
  ".host/vercel.json",
  JSON.stringify(
    {
      functions: { "api/index.mjs": { includeFiles: "{web/**,pools.json}", maxDuration: 60 } },
      rewrites: [{ source: "/(.*)", destination: "/api/index" }],
    },
    null,
    2,
  ),
);
console.log("wrote .host/");
