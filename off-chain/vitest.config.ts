import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// The demo client imports the SDK by its package name, as an outside app
// would; in tests that name resolves to the package entry (src/index.ts), so
// it sees the public exports and nothing else.
export default defineConfig({
  resolve: {
    alias: { "bintide-off-chain": fileURLToPath(new URL("./src/index.ts", import.meta.url)) },
  },
});
