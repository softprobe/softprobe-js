import { readFileSync } from "node:fs";
import type { LoadHook } from "node:module";
import { fileURLToPath } from "node:url";

const adapter = new URL("./auto-instrumentation.js", import.meta.url).href;

export const load: LoadHook = async (url, context, nextLoad) => {
  const loaded = await nextLoad(url, context);
  if (!url.startsWith("file:") || new URL(url).searchParams.has("iitm")) return loaded;
  const path = fileURLToPath(url).replaceAll("\\", "/");
  const core = path.endsWith("/node_modules/@earendil-works/pi-agent-core/dist/agent.js");
  const harness = path.endsWith("/node_modules/@earendil-works/pi-agent-core/dist/harness/agent-harness.js");
  if (!core && !harness) return loaded;
  let version: unknown;
  try {
    version = JSON.parse(readFileSync(new URL(harness ? "../../package.json" : "../package.json", url), "utf8")).version;
  } catch {
    return loaded;
  }
  if (version !== "0.80.10" || loaded.format !== "module" || !loaded.source) return loaded;
  const patch = harness ? "patchPiHarness" : "patchPiAgent";
  const constructor = harness ? "AgentHarness" : "Agent";
  const source = typeof loaded.source === "string" ? loaded.source : new TextDecoder().decode(loaded.source);
  if (!new RegExp(`^export class ${constructor} \\{$`, "m").test(source)) return loaded;
  return {
    ...loaded,
    source: `${source}\nimport { ${patch} as __softprobePiPatch } from ${JSON.stringify(adapter)};\n__softprobePiPatch(${constructor});\n`,
  };
};
