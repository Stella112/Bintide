// The HTTP API as Model Context Protocol tools, so an AI agent can read pools,
// quote and prepare transactions. One tool per route, generated from the route
// table. Nothing here signs: build tools return unsigned transactions.

import type { IncomingMessage, ServerResponse } from "node:http";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { type BinTide } from "../bintide/sdk.js";
import type { EventHub } from "./events.js";
import { routes, toJson, type Route } from "./routes.js";

/** Left out: live streams, webhooks (they make the server call out) and submitting. */
const exposed = (r: Route) => !r.stream && !r.path.startsWith("/webhooks") && r.path !== "/submit";

export const toolName = (r: Route) => `${r.method}_${r.path}`.toLowerCase().replace(/[{}]/g, "").replace(/[^a-z0-9]+/g, "_").replace(/_+$/, "");

export function mcpTools() {
  return routes.filter(exposed).map((route) => {
    const fields = [
      ...route.params.map((p) => [p.name, p] as const),
      ...Object.entries(route.body ?? {}),
    ];
    return {
      route,
      tool: {
        name: toolName(route),
        description: `${route.summary}.${route.path.startsWith("/build/") ? " Returns an UNSIGNED transaction for the user's own wallet to sign." : ""} Test network only.`,
        inputSchema: {
          type: "object" as const,
          properties: Object.fromEntries(fields.map(([name, f]) => [name, { type: "string", description: f.description ?? name }])),
          required: fields.filter(([, f]) => f.required).map(([name]) => name),
        },
      },
    };
  });
}

/** One stateless MCP exchange over HTTP (POST /mcp). */
export async function handleMcp(sdk: BinTide, events: EventHub, clean: (text: string) => string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const tools = mcpTools();
  const server = new Server({ name: "bintide", version: "0.1.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: tools.map((t) => t.tool) }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const found = tools.find((t) => t.tool.name === request.params.name);
    if (!found) return { isError: true, content: [{ type: "text" as const, text: `no tool ${request.params.name}` }] };
    const input = Object.fromEntries(Object.entries(request.params.arguments ?? {}).map(([k, v]) => [k, String(v)]));
    try {
      const out = await found.route.handler(sdk, input, { events });
      return { content: [{ type: "text" as const, text: clean(toJson(out)) }] };
    } catch (e) {
      return { isError: true, content: [{ type: "text" as const, text: clean((e as Error)?.message ?? String(e)) }] };
    }
  });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => void server.close());
  await server.connect(transport);
  await transport.handleRequest(req, res);
}
