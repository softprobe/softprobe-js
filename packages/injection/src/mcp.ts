import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { commands } from "./control.ts";

export async function mcp(send: (action: string, input: unknown) => Promise<{ ok: boolean }>) {
  const server = new Server({ name: "softprobe-inject", version: "1.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: Object.entries(commands).map(([name, schema]) => ({
      name: "inject_" + name,
      description: `Run ${name} on the local injection driver`,
      inputSchema: { ...z.toJSONSchema(schema), type: "object" as const },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const action = params.name.startsWith("inject_") ? params.name.slice(7) : "";
    const result = await send(action, params.arguments);
    return { content: [{ type: "text", text: JSON.stringify(result) }], isError: !result.ok };
  });
  await server.connect(new StdioServerTransport());
}
