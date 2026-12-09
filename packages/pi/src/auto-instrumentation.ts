import type { Agent } from "@earendil-works/pi-agent-core";
import { AsyncLocalStorage } from "node:async_hooks";
import { createOpenTelemetryTraceClient } from "@softprobe/tracing";
import { attachPiAgent } from "./core.js";
import { createPiObserver } from "./observer.js";

type AgentClass = typeof import("@earendil-works/pi-agent-core").Agent;
type AgentState = { warnedMissingId: boolean; sessionId?: string; detach?: () => void };
const states = new WeakMap<Agent, AgentState>();
const client = createOpenTelemetryTraceClient();
const patched = Symbol.for("@softprobe/pi/agent-core-patched");

function prepare(agent: Agent): void {
  if (agent.state.isStreaming) return;
  let state = states.get(agent);
  if (!state) {
    state = { warnedMissingId: false };
    states.set(agent, state);
  }
  let sessionId: unknown;
  try {
    sessionId = agent.sessionId;
  } catch (error) {
    state.detach?.();
    state.detach = undefined;
    state.sessionId = undefined;
    throw error;
  }
  if (typeof sessionId !== "string" || !sessionId.trim()) {
    state.detach?.();
    state.detach = undefined;
    state.sessionId = undefined;
    if (!state.warnedMissingId) {
      state.warnedMissingId = true;
      process.stderr.write("[softprobe-pi] Agent has a missing or invalid session ID; tracing is disabled to avoid combining chats.\n");
    }
    return;
  }
  if (state.sessionId === sessionId) return;
  state.detach?.();
  state.detach = undefined;
  state.sessionId = undefined;
  const attachment = attachPiAgent(agent, { client, sessionId });
  state.detach = attachment.detach;
  state.sessionId = sessionId;
}

export function patchPiAgent(AgentConstructor: AgentClass): void {
  const prototype = AgentConstructor.prototype;
  if (Reflect.get(prototype, patched)) return;
  Reflect.set(prototype, patched, true);

  for (const name of ["prompt", "continue"] as const) {
    const original = prototype[name];
    Reflect.set(prototype, name, new Proxy(original, {
      apply(target, receiver, args) {
        if (receiver instanceof AgentConstructor) {
          try { prepare(receiver); }
          catch (error) {
            process.stderr.write(`[softprobe-pi] ${error instanceof Error ? error.message : String(error)}\n`);
          }
        }
        return Reflect.apply(target, receiver, args);
      },
    }));
  }
}

type HarnessClass = typeof import("@earendil-works/pi-agent-core").AgentHarness;
type Harness = InstanceType<HarnessClass>;
const harnessPatched = Symbol.for("@softprobe/pi/agent-harness-patched");
type HarnessRun = { harness: Harness; observer: ReturnType<typeof createPiObserver> };
const harnessRuns = new AsyncLocalStorage<HarnessRun | undefined>();

function isAgentEvent(event: import("@earendil-works/pi-agent-core").AgentHarnessEvent): event is import("@earendil-works/pi-agent-core").AgentEvent {
  switch (event.type) {
    case "agent_start": case "agent_end": case "turn_start": case "turn_end":
    case "message_start": case "message_update": case "message_end":
    case "tool_execution_start": case "tool_execution_update": case "tool_execution_end":
      return true;
    default:
      return false;
  }
}

export function patchPiHarness(HarnessConstructor: HarnessClass): void {
  const prototype = HarnessConstructor.prototype;
  if (Reflect.get(prototype, harnessPatched)) return;
  const executeTurn = Reflect.get(prototype, "executeTurn");
  const createStreamFn = Reflect.get(prototype, "createStreamFn");
  const emitAny = Reflect.get(prototype, "emitAny");
  if (typeof executeTurn !== "function" || typeof createStreamFn !== "function" || typeof emitAny !== "function") return;
  Reflect.set(prototype, harnessPatched, true);

  Reflect.set(prototype, "executeTurn", new Proxy(executeTurn, {
    apply(target, receiver, args) {
      if (!(receiver instanceof HarnessConstructor)) return Reflect.apply(target, receiver, args);
      const turnState: unknown = args[0];
      const sessionId: unknown = turnState && typeof turnState === "object" ? Reflect.get(turnState, "sessionId") : undefined;
      if (typeof sessionId !== "string" || !sessionId.trim()) {
        process.stderr.write("[softprobe-pi] Harness has a missing session ID; tracing is disabled to avoid combining chats.\n");
        return harnessRuns.run(undefined, () => Reflect.apply(target, receiver, args));
      }
      const observer = createPiObserver({ client, sessionId });
      return harnessRuns.run({ harness: receiver, observer }, () => {
        try {
          return Promise.resolve(Reflect.apply(target, receiver, args)).finally(() => observer.close());
        } catch (error) {
          observer.close();
          throw error;
        }
      });
    },
  }));
  Reflect.set(prototype, "emitAny", new Proxy(emitAny, {
    apply(target, receiver, args) {
      const run = harnessRuns.getStore();
      if (run && run.harness === receiver && isAgentEvent(args[0])) {
        const event = args[0];
        if (event.type === "agent_end") {
          return Promise.resolve(Reflect.apply(target, receiver, args)).then(result => {
            run.observer.onEvent(event);
            return result;
          });
        }
        run.observer.onEvent(event);
      }
      return Reflect.apply(target, receiver, args);
    },
  }));
  Reflect.set(prototype, "createStreamFn", new Proxy(createStreamFn, {
    apply(target, receiver, args) {
      const original = Reflect.apply(target, receiver, args);
      if (!(receiver instanceof HarnessConstructor) || typeof original !== "function") return original;
      const run = harnessRuns.getStore();
      if (run?.harness !== receiver) return original;
      return new Proxy(original, {
        apply(stream, thisArg, streamArgs) {
          run.observer.beforeStream(streamArgs[0], streamArgs[1]);
          return Reflect.apply(stream, thisArg, streamArgs);
        },
      });
    },
  }));
}
