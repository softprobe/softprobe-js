import type { Agent, StreamFn } from "@earendil-works/pi-agent-core";
import { createPiObserver, type PiToolRequest, type PiTraceClient } from "./observer.js";

const attached = new WeakMap<Agent, ReturnType<typeof createPiObserver>>();

export function withPiToolContext<T>(
  agent: Agent,
  toolCallId: string,
  send: PiToolRequest<T>,
): T {
  const observer = attached.get(agent);
  return observer ? observer.withToolContext(toolCallId, send) : send(headers => ({ ...headers }));
}

/** Attach before prompting. The application owns the telemetry lifecycle. */
export function attachPiAgent(agent: Agent, options: { client: PiTraceClient; sessionId: string }): { detach(): void } {
  if (!options.sessionId.trim()) throw new Error("sessionId is required");
  if (agent.state.isStreaming) throw new Error("Attach only when the agent is idle");
  if (attached.has(agent)) throw new Error("This agent already has Softprobe tracing attached");
  const observer = createPiObserver(options);
  const original = agent.streamFn;
  const wrapped: StreamFn = (model, context, streamOptions) => {
    observer.beforeStream(model, context);
    return original.call(agent, model, context, streamOptions);
  };
  const unsubscribe = agent.subscribe(observer.onEvent);
  agent.streamFn = wrapped;
  attached.set(agent, observer);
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
