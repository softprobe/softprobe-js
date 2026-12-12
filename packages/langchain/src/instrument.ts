/**
 * Zero-setup LangChain instrumentation (env auto + `instrument()`).
 *
 * When standard OTLP headers contain the Ingestion Key, Softprobe adds its
 * handler to LangChain callback managers created by independent server requests.
 *
 * Opt out: SOFTPROBE_LANGCHAIN=0
 */
import { CallbackManager } from "@langchain/core/callbacks/manager";
import { setContextVariable } from "@langchain/core/context";
import {
  SoftprobeClient,
  resolveSoftprobeConfigFromEnv,
  type SoftprobeEnvSource,
} from "@softprobe/tracing";
import {
  CallbackHandler,
  type CallbackHandlerParams,
} from "./CallbackHandler.js";

export const SOFTPROBE_LANGCHAIN_CONTEXT_VAR = "softprobe_langchain_handler";

let hookRegistered = false;
let activeHandler: CallbackHandler | null = null;

function envFlagDisabled(
  env: SoftprobeEnvSource = process.env,
  name = "SOFTPROBE_LANGCHAIN",
): boolean {
  const raw = env[name];
  if (raw == null) return false;
  return ["0", "false", "off", "no"].includes(raw.trim().toLowerCase());
}

export function isInstrumented(): boolean {
  return activeHandler != null;
}

export function getHandler(): CallbackHandler | null {
  return activeHandler;
}

export function instrument(
  params: CallbackHandlerParams = {},
): CallbackHandler {
  if (!hookRegistered) {
    const configure = CallbackManager._configureSync;
    CallbackManager._configureSync = function (...args) {
      const existing = configure.apply(this, args);
      const handler = activeHandler;
      if (!handler) return existing;

      const manager = existing ?? new CallbackManager();
      if (!manager.handlers.some((callback) => callback.name === handler.name)) {
        manager.addHandler(handler, true);
      }
      return manager;
    };
    hookRegistered = true;
  }
  if (activeHandler == null || Object.keys(params).length > 0) {
    activeHandler = new CallbackHandler(params);
  }
  setContextVariable(SOFTPROBE_LANGCHAIN_CONTEXT_VAR, activeHandler);
  return activeHandler;
}

export function uninstrument(): void {
  setContextVariable(SOFTPROBE_LANGCHAIN_CONTEXT_VAR, undefined);
  activeHandler = null;
}

export function autoInstrumentFromEnv(
  params: CallbackHandlerParams = {},
  env: SoftprobeEnvSource = process.env,
): CallbackHandler | null {
  if (envFlagDisabled(env)) return null;
  const config = resolveSoftprobeConfigFromEnv({
    ...env,
    SOFTPROBE_BASE_URL:
      env.SOFTPROBE_BASE_URL?.trim() || "https://explorer.softprobe.ai/api/thelake",
  });
  if (!config) return null;
  const softprobeClient = params.softprobeClient ?? new SoftprobeClient({
    ingestionKey: config.ingestionKey,
    baseUrl: config.baseUrl,
    otlp: config.otlp,
    resourceAttributes: config.resourceAttributes,
    environment: config.environment,
    sessionId: config.sessionId,
    userId: config.userId,
    serviceName: config.serviceName,
  });
  return instrument({ ...params, softprobeClient });
}
