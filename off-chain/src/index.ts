// Library entry point. Re-exports the framework-agnostic core so the package
// can be imported from a backend or a frontend:
//
//   import { BinTidePool, quoteSwap, ProtocolSettings } from "bintide-off-chain";
//
// Node-only helpers (reading the blueprint from disk, building a wallet from
// environment variables, persisting the Settings deployment) live behind the
// "bintide-off-chain/node" subpath so they never reach a browser
// bundle.
export * from "./contract.js";
export * from "./settings.js";
export * from "./bintide/math.js";
export * from "./bintide/pool.js";
export * from "./bintide/observation.js";
export * from "./bintide/cover.js";
export * from "./bintide/pyth.js";
export * from "./bintide/sdk.js";
export * from "./bintide/dao.js";
