import type { Agent, StreamFn } from "@earendil-works/pi-agent-core";
import type { SoftprobeClient } from "@softprobe/tracing";
import { createPiObserver } from "./observer.js";

const attached = new WeakSet<Agent>();

/** Attach before prompting. The application owns the telemetry lifecycle. */
export function attachPiAgent(agent: Agent, options: { client: Pick<SoftprobeClient, "startAgent" | "startGeneration" | "startTool">; sessionId: string }): { detach(): void } {
  if (!options.sessionId.trim()) throw new Error("sessionId is required");
  if (agent.state.isStreaming) throw new Error("Attach only when the agent is idle");
  if (attached.has(agent)) throw new Error("This agent already has Softprobe tracing attached");
  attached.add(agent);
  const observer = createPiObserver(options);
  const original = agent.streamFn;
  const wrapped: StreamFn = (model, context, streamOptions) => {
    observer.beforeStream(model, context);
    return original.call(agent, model, context, streamOptions);
  };
  const unsubscribe = agent.subscribe(observer.onEvent);
  agent.streamFn = wrapped;
  let detached = false;
  return { detach() {
    if (detached) return;
    if (agent.state.isStreaming) throw new Error("Detach only when the agent is idle");
    unsubscribe();
    if (agent.streamFn === wrapped) agent.streamFn = original;
    observer.close();
    attached.delete(agent);
    detached = true;
  } };
}
