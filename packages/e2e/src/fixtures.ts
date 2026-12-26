import {
  test as webTest,
  web,
  surfaceOf,
  type Browser,
  type PlaywrightLiveSurface,
  type WebFixtures,
} from "@e2e-dev/web";
import {
  ConfigurationError,
  defineEngine,
  type EngineFixtureContext,
  type EngineHandle,
} from "e2e/engine";
import { ArexSink } from "./internal/arex-sink.js";
import { BlackboxSink } from "./internal/blackbox-sink.js";
import {
  attachEngineMetadata,
  clearActiveAttemptContext,
  clearActiveWorkerContext,
  registerTargetMetadata,
  resolveCurrentAttemptMetadata,
  resolveSinkConfig,
  setActiveAttemptContext,
  setActiveWorkerContext,
  splitSoftprobeWebOptions,
} from "./internal/config.js";
import {
  BrowserAttemptLedger,
  buildApiRoutePatterns,
} from "./internal/correlator.js";
import {
  pollExpectNoOutboundHttp,
  pollOutboundHttp,
  type VerifiedTraceEvent,
} from "./internal/poller.js";
import type { AttemptOptions, WebAttempt } from "./internal/attempt.js";
import { bindPlaywrightAttempt, boundPost, traceLedgers } from "./internal/playwright-attempt.js";
import { stageVerifiedTraceRecord } from "./internal/reporter.js";
import type { TraceSink } from "./internal/sink-shared.js";
import {
  createLedgerTriggerSource,
  type TriggerSource,
} from "./internal/trigger-source.js";
import type {
  ExpectNoOutboundHttpQuery,
  OutboundHttpCall,
  OutboundHttpQuery,
  SoftprobeWebOptions,
  TraceScope,
} from "./types.js";

interface WebBinding {
  context: ReturnType<PlaywrightLiveSurface["context"]>;
  active?: Promise<WebAttempt>;
}

const webBindings = new WeakMap<Browser, WebBinding>();

export async function bindWebAttempt(browser: Browser, options: AttemptOptions): Promise<WebAttempt> {
  const binding = webBindings.get(browser);
  if (!binding || !traceLedgers.has(binding.context)) throw new Error("Expected an active softprobeWeb fixture");
  if (binding.active) throw new Error("Web browser already bound");
  const pending = bindPlaywrightAttempt(binding.context, options);
  binding.active = pending;
  try {
    const attempt = await binding.active;
    return {
      ...attempt,
      async stop() {
        if (webBindings.get(browser) === binding && binding.active === pending) delete binding.active;
        await attempt.stop();
      },
    };
  } catch (error) {
    delete binding.active;
    throw error;
  }
}

export interface SoftprobeTestFixtures {
  readonly trace: TraceScope;
}

function isBrowserFixture(value: unknown): value is Browser {
  return (
    typeof value === "object" &&
    value !== null &&
    "route" in value &&
    typeof value.route === "function"
  );
}

export function softprobeWeb(
  options: SoftprobeWebOptions = {},
): EngineHandle<WebFixtures> {
  const { webOptions, metadata } = splitSoftprobeWebOptions(options);
  const base = web(webOptions);
  const baseBrowserFactory = base.fixtures?.["browser"];
  if (typeof baseBrowserFactory !== "function") {
    throw new ConfigurationError(
      "INVALID_CONFIG",
      "Expected @e2e-dev/web engine to expose a browser fixture factory",
    );
  }

  const wrapped = defineEngine<WebFixtures>({
    name: base.name,
    version: base.version,
    spiVersion: base.spiVersion,
    ...(base.platform === undefined ? {} : { platform: base.platform }),
    ...(base.workers === undefined ? {} : { workers: base.workers }),
    ...(base.prepare === undefined ? {} : { prepare: (info) => base.prepare!(info) }),
    ...(base.finish === undefined ? {} : { finish: (info) => base.finish!(info) }),
    ...(base.doctor === undefined ? {} : { doctor: (info) => base.doctor!(info) }),
    init: async (info) => {
      setActiveWorkerContext({
        targetName: info.targetName,
        runId: info.runId,
        projectRoot: info.projectRoot,
        env: info.env,
        appOrigin: info.app.origin,
        metadata,
      });
      await base.init?.(info);
    },
    startAttempt: async (context) => {
      setActiveAttemptContext({
        attemptId: context.attemptId,
        artifactsDir: context.artifactsDir,
      });
      await base.startAttempt?.(context);
    },
    ...(base.settleAttempt === undefined
      ? {}
      : { settleAttempt: (context) => base.settleAttempt!(context) }),
    endAttempt: async (context) => {
      try {
        await base.endAttempt?.(context);
      } finally {
        clearActiveAttemptContext();
      }
    },
    dispose: async (context) => {
      try {
        await base.dispose?.(context);
      } finally {
        clearActiveWorkerContext();
      }
    },
    ...(base.observe === undefined
      ? {}
      : { observe: (operation, observeOptions) => base.observe!(operation, observeOptions) }),
    ...(base.readStyle === undefined
      ? {}
      : {
          readStyle: (ref, properties, operation) =>
            base.readStyle!(ref, properties, operation),
        }),
    ...(base.locate === undefined
      ? {}
      : { locate: (expression, operation) => base.locate!(expression, operation) }),
    ...(base.perform === undefined
      ? {}
      : { perform: (ref, action, operation) => base.perform!(ref, action, operation) }),
    ...(base.actions === undefined ? {} : { actions: base.actions }),
    ...(base.tapModifiers === undefined ? {} : { tapModifiers: base.tapModifiers }),
    ...(base.performAt === undefined
      ? {}
      : {
          performAt: (point, action, operation) =>
            base.performAt!(point, action, operation),
        }),
    ...(base.pointerActions === undefined
      ? {}
      : { pointerActions: base.pointerActions }),
    ...(base.keyboard === undefined ? {} : { keyboard: base.keyboard }),
    validateApp: (app, info) => {
      registerTargetMetadata(info.targetName, metadata);
      base.validateApp?.(app, info);
    },
    ...(base.secrets === undefined ? {} : { secrets: base.secrets }),
    ...(base.session === undefined ? {} : { session: base.session }),
    ...(base.artifacts === undefined ? {} : { artifacts: base.artifacts }),
    ...(base.state === undefined ? {} : { state: base.state }),
    ...(base.isolation === undefined ? {} : { isolation: base.isolation }),
    fixtures: {
      browser: (context: EngineFixtureContext): Browser => {
        const created = baseBrowserFactory(context);
        if (!isBrowserFixture(created)) {
          throw new ConfigurationError(
            "INVALID_CONFIG",
            "Expected @e2e-dev/web browser fixture factory to return a Browser surface",
          );
        }
        const surface = surfaceOf(base);
        if (surface) webBindings.set(created, { context: surface.context() });
        return created;
      },
    },
  });

  attachEngineMetadata(wrapped, metadata);
  return wrapped;
}

export function buildSinkFromResolved(
  options: SoftprobeWebOptions,
  env: Readonly<Record<string, string | undefined>>,
): TraceSink {
  const sinkConfig = resolveSinkConfig(options, env);
  if (sinkConfig.kind === "blackbox") {
    return new BlackboxSink({
      endpoint: sinkConfig.endpoint,
      softprobeApiKey: sinkConfig.softprobeApiKey,
      workspaceId: sinkConfig.workspaceId,
      explorerUrl: sinkConfig.explorerUrl,
    });
  }
  if (sinkConfig.kind === "arex") {
    return new ArexSink({
      endpoint: sinkConfig.endpoint,
      appId: sinkConfig.appId,
      token: sinkConfig.token,
      tenantId: sinkConfig.tenantId,
      explorerUrl: sinkConfig.explorerUrl,
    });
  }
  const _exhaustive: never = sinkConfig;
  return _exhaustive;
}

export function createTraceScope(options: {
  readonly triggerSource: TriggerSource;
  readonly resolveSink: () => TraceSink;
  readonly onVerifiedTrace?: (event: VerifiedTraceEvent) => void;
  readonly pollingDefaults: {
    readonly pollTimeoutMs: number;
    readonly pollIntervalMs: number;
    readonly settleMs: number;
  };
  readonly signal: AbortSignal;
}): TraceScope {
  return {
    async window(fn: () => Promise<void>): Promise<TraceScope> {
      const childSource = await options.triggerSource.captureWindow(fn);
      return createTraceScope({
        ...options,
        triggerSource: childSource,
      });
    },

    async outboundHttp(query: OutboundHttpQuery): Promise<OutboundHttpCall> {
      const sink = options.resolveSink();
      return pollOutboundHttp(
        {
          triggerSource: options.triggerSource,
          sink,
          defaults: options.pollingDefaults,
          signal: options.signal,
          onVerifiedTrace: options.onVerifiedTrace,
        },
        query,
      );
    },

    async expectNoOutboundHttp(query?: ExpectNoOutboundHttpQuery): Promise<void> {
      const sink = options.resolveSink();
      return pollExpectNoOutboundHttp(
        {
          triggerSource: options.triggerSource,
          sink,
          defaults: options.pollingDefaults,
          signal: options.signal,
          onVerifiedTrace: options.onVerifiedTrace,
        },
        query,
      );
    },
  };
}

export const test = webTest.extend<SoftprobeTestFixtures>({
  trace: [
    async ({ browser, app }, use) => {
      const current = resolveCurrentAttemptMetadata();
      const ledger = new BrowserAttemptLedger();
      const patterns = buildApiRoutePatterns(
        app.baseUrl,
        current.metadata.apiOrigins,
      );

      const binding = webBindings.get(browser);
      if (binding) traceLedgers.set(binding.context, ledger);
      for (const pattern of patterns) {
        await browser.route(pattern, (route) => {
          if (binding && boundPost(binding.context, route.request.method, route.request.url)) {
            return route.fallback();
          }
          return ledger.handleRoute(route);
        });
      }

      let cachedSink: TraceSink | undefined;
      const resolveSink = (): TraceSink => {
        cachedSink ??= buildSinkFromResolved(
          current.metadata.rawOptions,
          current.env,
        );
        return cachedSink;
      };

      const abortController = new AbortController();
      const scope = createTraceScope({
        triggerSource: createLedgerTriggerSource(ledger),
        resolveSink,
        pollingDefaults: current.metadata.polling,
        signal: abortController.signal,
        onVerifiedTrace: (event) => {
          stageVerifiedTraceRecord({
            runId: current.runId,
            projectRoot: current.projectRoot,
            targetName: current.targetName,
            attemptId: current.attemptId,
            artifactsDir: current.artifactsDir,
            event,
          });
        },
      });

      try {
        await use(scope);
      } finally {
        abortController.abort();
        if (binding) {
          webBindings.delete(browser);
          traceLedgers.delete(binding.context);
          if (binding.active) await (await binding.active).stop();
        }
      }
    },
    { scope: "test", auto: true },
  ],
});

export const { describe, beforeEach, afterEach, beforeAll, afterAll } = test;
