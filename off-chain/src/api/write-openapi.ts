// `just openapi`: write off-chain/openapi.json from the route table.
import { writeFileSync } from "node:fs";
import { openapi } from "./openapi.js";

writeFileSync("openapi.json", JSON.stringify(openapi(), null, 2) + "\n");
console.log("wrote openapi.json");
