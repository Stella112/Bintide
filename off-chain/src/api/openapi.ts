// The OpenAPI 3.1 description, generated from the route table. Never edit
// off-chain/openapi.json by hand: run `just openapi` (a test fails when the
// file and the routes disagree).

import { routes } from "./routes.js";

export function openapi() {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const r of routes) {
    const op: Record<string, unknown> = {
      summary: r.summary,
      operationId: `${r.method.toLowerCase()}${r.path.replace(/[{}]/g, "").replace(/\/(\w)/g, (_m, c: string) => c.toUpperCase())}`,
      parameters: r.params.map((p) => ({
        name: p.name,
        in: p.in,
        required: p.in === "path" ? true : p.required,
        description: p.description,
        schema: { type: p.type, ...(p.enum ? { enum: p.enum } : {}) },
      })),
      responses: {
        "200": { description: r.returns, content: { "application/json": { schema: { type: "object" } } } },
        "400": { description: "The request is invalid.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        ...(r.method === "POST" || r.path === "/cover/quote"
          ? {
              [r.path === "/cover/quote" ? "501" : "422"]: {
                description: r.path === "/cover/quote" ? "Not built." : "The quote cannot be filled; the error says why.",
                content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
              },
            }
          : {}),
      },
    };
    if (r.body) {
      const required = Object.entries(r.body).filter(([, f]) => f.required).map(([k]) => k);
      op.requestBody = {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required,
              properties: Object.fromEntries(
                Object.entries(r.body).map(([k, f]) => [k, { type: f.type, description: f.description, ...(f.enum ? { enum: f.enum } : {}) }]),
              ),
            },
          },
        },
      };
    }
    (paths[r.path] ??= {})[r.method.toLowerCase()] = op;
  }
  return {
    openapi: "3.1.0",
    info: {
      title: "BinTide API",
      version: "0.1.0",
      description:
        "Read pools, quote, and build unsigned transactions for the BinTide bin pool on Cardano. Amounts are decimal strings in the asset's smallest unit; prices are scaled by 10^12, quote per base unit. Generated from off-chain/src/api/routes.ts.",
    },
    paths,
    components: {
      schemas: {
        Error: { type: "object", required: ["error"], properties: { error: { type: "string" } } },
      },
    },
  };
}
