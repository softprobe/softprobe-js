import { Plugin } from "@opencode/plugin";
import type { PluginOptions } from "@opencode/plugin";

export const BLACKBOX_MCP_NAME = "blackbox";
export const DEFAULT_BLACKBOX_MCP_URL = "https://explorer.softprobe.ai/mcp";

export const BLACKBOX_SYSTEM_PROMPT = [
  "You have access to the Softprobe Blackbox MCP server (`blackbox`).",
  "Use `blackbox` tools when investigating recorded application or agent sessions, traces, spans, errors, latency, LLM/tool calls, or E2E flows in Softprobe Explorer.",
  "For zero-instrumentation UI-only web or mobile tests with no session URL and no backend trace assertions, do not require Explorer login or `blackbox` MCP auth; inspect routes/screens, automatically pick a primary user journey if the user did not name a flow, scaffold `@softprobe/e2e`, `@playwright/test`, or `@softprobe/e2e/mobile`, write and run a real flow test (not just a trivial smoke check), and suggest next steps (plain-English `.e2e/cache/` flows, `trace.outboundHttp` backend checks, or recorded Explorer sessions).",
  "For test authoring with Blackbox, route by input: write greenfield `@playwright/test` + `@softprobe/e2e/playwright` specs (with `trace.outboundHttp` and `.e2e/cache/` for plain-English steps) from goals, call `get_session_semantic_actions` + `get_trace` for recorded web or mobile sessions, or call `get_trace` to turn failing traces into minimal regression tests (using `@softprobe/e2e/mobile` (`{ app, screen, device, trace }`) or Maestro (`.yaml`) for iOS and Android).",
  "When the user asks to set up or bootstrap Blackbox telemetry for a repo (including OpenCode trajectory capture with `@softprobe/opencode-plugin` and `~/.config/opencode/opencode-softprobe.json`), call `whoami` once first, detect the repo stack, call `bootstrap_project` (prompting once via `select_workspace` if `workspace_picker_required` is returned) to get the workspace Default Ingestion Key, ensure `.gitignore` covers `.env*` before writing `INGESTION_KEY` to `.env.local` without printing raw `spk_...` keys in chat, configure `OTEL_SERVICE_NAME` / `SOFTPROBE_AGENT_NAME` (`agent.name` resource attribute for AI agents) when wiring the detected SDK or `obi.yaml`, and verify with a live request or labeled connectivity ping (no separate Agent registration is required; use `list_ingestion_keys`/`get_ingestion_key` for workspace keys and `list_services`/`list_agents` to inspect observed telemetry).",
  "If a `blackbox` MCP tool call fails due to missing or expired authentication, do not poll `whoami` in a loop; instruct the user to run `opencode mcp auth blackbox` and ask them to reply when done.",
].join(" ");

/**
 * Resolve the remote Blackbox MCP endpoint URL from plugin options or `BLACKBOX_MCP_URL`.
 */
export function resolveBlackboxMcpUrl(
  options?: PluginOptions,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (typeof options?.url === "string" && options.url.trim().length > 0) {
    return options.url.trim();
  }
  const envUrl = env.BLACKBOX_MCP_URL?.trim();
  if (envUrl && envUrl.length > 0) {
    return envUrl;
  }
  return DEFAULT_BLACKBOX_MCP_URL;
}

/**
 * OpenCode plugin that registers the `blackbox` remote HTTP MCP server and
 * injects Blackbox usage guidance into the chat system prompt.
 */
export const BlackboxPlugin: Plugin.Plugin = Plugin.define({
  id: "softprobe-blackbox",
  async setup(context) {
    const url = resolveBlackboxMcpUrl(context.options);

    await context.mcp.transform((editor) => {
      if (!editor.get(BLACKBOX_MCP_NAME)) {
        editor.set(BLACKBOX_MCP_NAME, { type: "remote", url });
      }
    });

    await context.session.hook("context", (event) => {
      if (
        !event.system.some(
          (part) => part.type === "text" && part.text === BLACKBOX_SYSTEM_PROMPT,
        )
      ) {
        event.system.push({ type: "text", text: BLACKBOX_SYSTEM_PROMPT });
      }
    });
  },
});

export default BlackboxPlugin;
