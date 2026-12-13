import type { AddressInfo } from "node:net";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { describe, expect, it } from "vitest";

import type { BinTide } from "../bintide/sdk.js";
import { createApiServer } from "./server.js";

describe("MCP endpoint", () => {
  it("lists the API as tools and calls one; nothing signs or submits", async () => {
    const sdk = { discoverPools: async () => [{ name: "A/B", fee: 30n }] } as unknown as BinTide;
    const server = createApiServer(sdk, { webDir: null });
    await new Promise<void>((r) => server.listen(0, r));
    const client = new Client({ name: "test", version: "1" });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`)));
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(names).toContain("get_pools");
      expect(names).toContain("post_build_swap");
      expect(names.filter((n) => /submit|webhook|events/.test(n))).toEqual([]);
      const out = await client.callTool({ name: "get_pools", arguments: {} });
      expect(JSON.stringify(out.content)).toContain("A/B");
    } finally {
      await client.close();
      server.close();
    }
  });
});
