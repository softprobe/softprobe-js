import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { resolve, join } from 'node:path';
import { cp, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';

type OtlpValue = { stringValue?: string; intValue?: string; doubleValue?: number; arrayValue?: { values?: OtlpValue[] } };
type OtlpAttribute = { key: string; value: OtlpValue };
type OtlpSpan = { name: string; traceId: string; spanId: string; parentSpanId?: string; startTimeUnixNano: string; endTimeUnixNano: string; status?: { code?: number; message?: string }; attributes: OtlpAttribute[]; events?: { name: string; attributes: OtlpAttribute[] }[] };
type OtlpRequest = { resourceSpans?: { resource?: { attributes?: OtlpAttribute[] }; scopeSpans?: { spans?: OtlpSpan[] }[] }[] };

function attributes(values: OtlpAttribute[]) {
  return Object.fromEntries(values.map(({ key, value }) => [key, value.stringValue ?? value.intValue ?? value.doubleValue ?? value.arrayValue?.values?.map(item => item.stringValue)]));
}

it('traces unchanged Pi applications through the OpenTelemetry zero-code SDK and keeps chats separate', async () => {
  const received: OtlpRequest[] = [];
  const toolRequests: Array<{ tracestate: string | undefined; baggage: string | undefined }> = [];
  let rejectExports = false;
  let failedExports = 0;
  const server = createServer((request, response) => {
    if (request.url === '/travel') {
      toolRequests.push({ tracestate: request.headers.tracestate, baggage: request.headers.baggage });
      response.end('OK');
      return;
    }
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      if (rejectExports) { failedExports++; response.writeHead(503); response.end(); return; }
      try { received.push(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { response.writeHead(400); response.end(); return; }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{}');
    });
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No collector address');
  const fixture = resolve('test/zero-code-app.mjs');
  const run = ({ enabled, noSessionId = false, fixturePath = fixture, otelSdk = true, dropSessionId = false, awaitReentrant = false, endFailure = false, otelEsmLoader = false, invalidSessionId = false, throwingSessionId = false, outboundUrl }: { enabled: boolean; noSessionId?: boolean; fixturePath?: string; otelSdk?: boolean; dropSessionId?: boolean; awaitReentrant?: boolean; endFailure?: boolean; otelEsmLoader?: boolean; invalidSessionId?: boolean; throwingSessionId?: boolean; outboundUrl?: string }) => new Promise<{ code: number | null; output: string }>((done, reject) => {
    const child = spawn(process.execPath, outboundUrl ? [fixturePath, outboundUrl] : [fixturePath], { cwd: process.cwd(), env: {
      ...process.env,
      NODE_OPTIONS: enabled ? `${otelEsmLoader ? '--experimental-loader=@opentelemetry/instrumentation/hook.mjs ' : ''}${otelSdk ? '--import @opentelemetry/auto-instrumentations-node/register ' : ''}--import @softprobe/pi/register` : '',
      OTEL_SERVICE_NAME: 'pi-zero-code-test', OTEL_RESOURCE_ATTRIBUTES: 'agent.name=pi-zero-code-test', OTEL_TRACES_EXPORTER: 'otlp', OTEL_METRICS_EXPORTER: 'none', OTEL_LOGS_EXPORTER: 'none',
      OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json', OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${address.port}/v1/traces`,
      OTEL_BSP_SCHEDULE_DELAY: '100', OTEL_BSP_EXPORT_TIMEOUT: '1000', OTEL_EXPORTER_OTLP_TIMEOUT: '1000', PI_TEST_NO_ID: noSessionId ? 'true' : '', PI_TEST_DROP_ID: dropSessionId ? 'true' : '', PI_TEST_AWAIT_REENTRANT: awaitReentrant ? 'true' : '', PI_TEST_END_FAILURE: endFailure ? 'true' : '', PI_TEST_BAD_ID: invalidSessionId ? 'true' : '', PI_TEST_THROWING_ID: throwingSessionId ? 'true' : '',
    }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const timeout = setTimeout(() => child.kill('SIGKILL'), 30000);
    child.stdout.on('data', chunk => output += chunk);
    child.stderr.on('data', chunk => output += chunk);
    child.on('error', error => { clearTimeout(timeout); reject(error); });
    child.on('close', code => { clearTimeout(timeout); done({ code, output }); });
  });
  try {
    const baseline = await run({ enabled: false });
    expect(baseline.code, baseline.output).toBe(0);
    expect(baseline.output).toContain('application completed');
    expect(received).toHaveLength(0);
    const preloadOnly = await run({ enabled: true, otelSdk: false });
    expect(preloadOnly.code, preloadOnly.output).toBe(0);
    expect(preloadOnly.output).toContain('application completed');
    expect(received).toHaveLength(0);
    const instrumented = await run({ enabled: true, outboundUrl: `http://127.0.0.1:${address.port}/travel` });
    expect(instrumented.code, instrumented.output).toBe(0);
    expect(instrumented.output).toContain('application completed');
    const groups = received.flatMap(req => req.resourceSpans ?? []);
    expect(groups.some(group => { const resource = attributes(group.resource?.attributes ?? []); return resource['service.name'] === 'pi-zero-code-test' && resource['agent.name'] === 'pi-zero-code-test'; })).toBe(true);
    const spans = groups.flatMap(group => group.scopeSpans ?? []).flatMap(scope => scope.spans ?? []);
    const agents = spans.filter(span => span.name === 'pi.turn');
    const generations = spans.filter(span => span.name === 'pi.generation');
    const tools = spans.filter(span => attributes(span.attributes)['sp.observation.type'] === 'tool');
    expect(agents).toHaveLength(4);
    expect(generations).toHaveLength(8);
    expect(tools).toHaveLength(4);
    expect(toolRequests).toHaveLength(4);
    expect(JSON.stringify(received)).not.toContain('fixture-secret-value');
    expect(JSON.stringify(received)).toContain('[REDACTED]');
    const grouped = agents.map(span => attributes(span.attributes)['sp.session.id']);
    expect(grouped.filter(id => id === 'conversation-a')).toHaveLength(2);
    expect(grouped.filter(id => id === 'conversation-b')).toHaveLength(1);
    expect(grouped.filter(id => id === 'conversation-c')).toHaveLength(1);
    for (const agent of agents) {
      const session = attributes(agent.attributes)['sp.session.id'];
      const children = generations.filter(span => span.parentSpanId === agent.spanId && span.traceId === agent.traceId);
      expect(children).toHaveLength(2);
      expect(children.every(span => attributes(span.attributes)['gen_ai.conversation.id'] === session)).toBe(true);
      for (const generation of children) {
        const fields = attributes(generation.attributes);
        expect(fields['gen_ai.request.model']).toBe('fixture-model');
        expect(fields['gen_ai.provider.name']).toBe('fixture');
        expect(fields['gen_ai.response.id']).toContain('response-');
        expect(Number(fields['gen_ai.usage.input_tokens'])).toBe(7);
        expect(Number(fields['gen_ai.usage.output_tokens'])).toBe(3);
        expect(Number(fields['gen_ai.usage.total_tokens'])).toBe(10);
        expect(Number(fields['sp.cost.input'])).toBe(0.01);
        expect(Number(fields['sp.cost.output'])).toBe(0.02);
        expect(Number(fields['sp.cost.total'])).toBe(0.03);
        expect(fields['gen_ai.response.finish_reasons']).toBeDefined();
        expect(generation.events?.some(event => event.name === 'gen_ai.content.prompt')).toBe(true);
        expect(generation.events?.some(event => event.name === 'gen_ai.content.completion')).toBe(true);
        expect(BigInt(generation.endTimeUnixNano)).toBeGreaterThanOrEqual(BigInt(generation.startTimeUnixNano));
      }
      expect(children.some(span => JSON.stringify(span.events).includes('fixture reasoning'))).toBe(true);
      expect(children.some(span => JSON.stringify(span.events).includes('answer-'))).toBe(true);
      const tool = tools.find(span => children.some(parent => parent.spanId === span.parentSpanId) && span.traceId === agent.traceId);
      expect(tool).toBeDefined();
      expect(attributes(tool!.attributes)['sp.input']).toContain('argument-');
      expect(attributes(tool!.attributes)['sp.output']).toContain('result ');
      const toolFields = attributes(tool!.attributes);
      expect(toolFields['sp.session.id']).toBe(session);
      expect(toolFields['gen_ai.tool.name']).toBe('echo');
      expect(toolFields['gen_ai.tool.call.id']).toContain('call-');
      expect(toolFields['sp.tool.status']).toBe('ok');
      expect(toolRequests).toContainEqual({
        tracestate: `sp=tid:${tool!.traceId};sid:${tool!.spanId}`,
        baggage: `tenant=travel,sp.session.id=${session}`,
      });
      const requestSpans = spans.filter(span => span.name === 'POST' && span.parentSpanId === tool!.spanId);
      expect(requestSpans).toHaveLength(1);
      expect(requestSpans[0].traceId).toBe(tool!.traceId);
      const parent = children.find(span => span.spanId === tool!.parentSpanId)!;
      expect(BigInt(parent.endTimeUnixNano)).toBeLessThanOrEqual(BigInt(tool!.startTimeUnixNano));
      expect(BigInt(tool!.endTimeUnixNano)).toBeGreaterThanOrEqual(BigInt(tool!.startTimeUnixNano));
    }
    received.length = 0;
    const fallback = await run({ enabled: true, noSessionId: true });
    expect(fallback.code, fallback.output).toBe(0);
    const fallbackSpans = received.flatMap(req => req.resourceSpans ?? []).flatMap(group => group.scopeSpans ?? []).flatMap(scope => scope.spans ?? []).filter(span => span.name === 'pi.turn');
    expect(fallbackSpans).toHaveLength(1);
    expect(attributes(fallbackSpans[0].attributes)['sp.session.id']).toBe('conversation-b');
    expect(fallback.output).toContain('missing or invalid session ID');
    received.length = 0;
    const dropped = await run({ enabled: true, dropSessionId: true });
    expect(dropped.code, dropped.output).toBe(0);
    const droppedAgents = received.flatMap(req => req.resourceSpans ?? []).flatMap(group => group.scopeSpans ?? []).flatMap(scope => scope.spans ?? []).filter(span => span.name === 'pi.turn');
    expect(droppedAgents).toHaveLength(3);
    expect(droppedAgents.some(span => String(attributes(span.attributes)['sp.input']).includes('first conversation C'))).toBe(false);
    expect(dropped.output).toContain('missing or invalid session ID');
    received.length = 0;
    const invalid = await run({ enabled: true, invalidSessionId: true });
    expect(invalid.code, invalid.output).toBe(0);
    expect(invalid.output).toContain('missing or invalid session ID');
    const invalidAgents = received.flatMap(req => req.resourceSpans ?? []).flatMap(group => group.scopeSpans ?? []).flatMap(scope => scope.spans ?? []).filter(span => span.name === 'pi.turn');
    expect(invalidAgents).toHaveLength(3);
    expect(invalidAgents.some(span => String(attributes(span.attributes)['sp.input']).includes('first conversation C'))).toBe(false);
    received.length = 0;
    const throwing = await run({ enabled: true, throwingSessionId: true });
    expect(throwing.code, throwing.output).toBe(0);
    expect(throwing.output).toContain('application completed');
    expect(throwing.output).toContain('transient ID lookup failed');
    const throwingAgents = received.flatMap(req => req.resourceSpans ?? []).flatMap(group => group.scopeSpans ?? []).flatMap(scope => scope.spans ?? []).filter(span => span.name === 'pi.turn');
    expect(throwingAgents).toHaveLength(4);
    expect(throwingAgents.some(span => String(attributes(span.attributes)['sp.input']).includes('first conversation C'))).toBe(false);
    const recovered = throwingAgents.find(span => String(attributes(span.attributes)['sp.input']).includes('second conversation C'));
    expect(recovered).toBeDefined();
    expect(attributes(recovered!.attributes)['sp.session.id']).toBe('conversation-c');
    received.length = 0;
    const dir = await mkdtemp(join(tmpdir(), 'pi-nested-module-'));
    try {
      const scope = join(dir, 'node_modules', '@earendil-works');
      await mkdir(scope, { recursive: true });
      await cp(resolve('node_modules/@earendil-works/pi-agent-core'), join(scope, 'pi-agent-core'), { recursive: true });
      await symlink(resolve('node_modules/@earendil-works/pi-ai'), join(scope, 'pi-ai'), 'dir');
      for (const dependency of ['ignore', 'typebox', 'yaml']) {
        await symlink(resolve('../../node_modules', dependency), join(dir, 'node_modules', dependency), 'dir');
      }
      const nestedFixture = join(dir, 'app.mjs');
      await cp(fixture, nestedFixture);
      const nested = await run({ enabled: true, fixturePath: nestedFixture });
      expect(nested.code, nested.output).toBe(0);
      const nestedSpans = received.flatMap(req => req.resourceSpans ?? []).flatMap(group => group.scopeSpans ?? []).flatMap(scope => scope.spans ?? []);
      expect(nestedSpans.filter(span => span.name === 'pi.turn')).toHaveLength(4);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    received.length = 0;
    const harness = await run({ enabled: true, fixturePath: resolve('test/zero-code-harness-app.mjs') });
    expect(harness.code, harness.output).toBe(0);
    const identityLine = harness.output.split('\n').find(line => line.startsWith('CHAT_IDS '));
    expect(identityLine, harness.output).toBeDefined();
    const ids = JSON.parse(identityLine!.slice('CHAT_IDS '.length));
    expect(new Set([ids.firstId, ids.otherId, ids.forkId]).size).toBe(3);
    const harnessSpans = received.flatMap(req => req.resourceSpans ?? []).flatMap(group => group.scopeSpans ?? []).flatMap(scope => scope.spans ?? []);
    const harnessAgents = harnessSpans.filter(span => span.name === 'pi.turn');
    const harnessGenerations = harnessSpans.filter(span => span.name === 'pi.generation');
    const harnessTools = harnessSpans.filter(span => attributes(span.attributes)['sp.observation.type'] === 'tool');
    expect(harnessAgents).toHaveLength(5);
    expect(harnessGenerations).toHaveLength(10);
    expect(harnessTools).toHaveLength(5);
    expect(harnessAgents.filter(span => attributes(span.attributes)['sp.session.id'] === ids.firstId)).toHaveLength(3);
    expect(harnessAgents.filter(span => attributes(span.attributes)['sp.session.id'] === ids.otherId)).toHaveLength(1);
    expect(harnessAgents.filter(span => attributes(span.attributes)['sp.session.id'] === ids.forkId)).toHaveLength(1);
    for (const agent of harnessAgents) {
      const session = attributes(agent.attributes)['sp.session.id'];
      const children = harnessGenerations.filter(span => span.parentSpanId === agent.spanId && span.traceId === agent.traceId);
      expect(children).toHaveLength(2);
      expect(children.every(span => attributes(span.attributes)['gen_ai.conversation.id'] === session)).toBe(true);
      expect(children.some(span => JSON.stringify(span.events).includes('harness reasoning'))).toBe(true);
      expect(children.some(span => JSON.stringify(span.events).includes('harness answer'))).toBe(true);
      const tool = harnessTools.find(span => children.some(parent => parent.spanId === span.parentSpanId) && span.traceId === agent.traceId);
      expect(tool).toBeDefined();
      expect(attributes(tool!.attributes)['sp.session.id']).toBe(session);
      expect(attributes(tool!.attributes)['sp.output']).toContain('result harness argument');
    }
    received.length = 0;
    const esmLoader = await run({ enabled: true, fixturePath: resolve('test/zero-code-harness-app.mjs'), otelEsmLoader: true });
    expect(esmLoader.code, esmLoader.output).toBe(0);
    const esmSpans = received.flatMap(req => req.resourceSpans ?? []).flatMap(group => group.scopeSpans ?? []).flatMap(scope => scope.spans ?? []);
    expect(esmSpans.filter(span => span.name === 'pi.turn')).toHaveLength(5);
    received.length = 0;
    const esmAgent = await run({ enabled: true, otelEsmLoader: true });
    expect(esmAgent.code, esmAgent.output).toBe(0);
    const esmAgentSpans = received.flatMap(req => req.resourceSpans ?? []).flatMap(group => group.scopeSpans ?? []).flatMap(scope => scope.spans ?? []);
    expect(esmAgentSpans.filter(span => span.name === 'pi.turn')).toHaveLength(4);
    for (const awaitReentrant of [false, true]) {
      received.length = 0;
      const reentrant = await run({ enabled: true, fixturePath: resolve('test/zero-code-reentrant-app.mjs'), awaitReentrant });
      expect(reentrant.code, reentrant.output).toBe(0);
      const idLine = reentrant.output.split('\n').find(line => line.startsWith('CHAT_ID '));
      expect(idLine, reentrant.output).toBeDefined();
      const reentrantId = idLine!.slice('CHAT_ID '.length);
      const reentrantSpans = received.flatMap(req => req.resourceSpans ?? []).flatMap(group => group.scopeSpans ?? []).flatMap(scope => scope.spans ?? []);
      const reentrantAgents = reentrantSpans.filter(span => span.name === 'pi.turn');
      const reentrantGenerations = reentrantSpans.filter(span => span.name === 'pi.generation');
      expect(reentrantAgents).toHaveLength(2);
      expect(reentrantGenerations).toHaveLength(2);
      for (const [prompt, answer] of [['first', 'answer-1'], ['second', 'answer-2']]) {
        const agent = reentrantAgents.find(span => String(attributes(span.attributes)['sp.input']).includes(prompt));
        expect(agent, prompt).toBeDefined();
        expect(attributes(agent!.attributes)['sp.session.id']).toBe(reentrantId);
        expect(String(attributes(agent!.attributes)['sp.output'])).toContain(answer);
        expect(reentrantGenerations.filter(span => span.parentSpanId === agent!.spanId && span.traceId === agent!.traceId)).toHaveLength(1);
      }
    }
    received.length = 0;
    const failedListener = await run({ enabled: true, fixturePath: resolve('test/zero-code-reentrant-app.mjs'), endFailure: true });
    expect(failedListener.code, failedListener.output).toBe(0);
    expect(failedListener.output).toContain('RESULT error listener failed');
    const failedSpans = received.flatMap(req => req.resourceSpans ?? []).flatMap(group => group.scopeSpans ?? []).flatMap(scope => scope.spans ?? []).filter(span => span.name === 'pi.turn');
    expect(failedSpans).toHaveLength(1);
    expect(failedSpans[0].status?.code).toBe(2);
    expect(String(attributes(failedSpans[0].attributes)['sp.output'])).toContain('listener failed');
    rejectExports = true;
    const unavailable = await run({ enabled: true });
    expect(unavailable.code, unavailable.output).toBe(0);
    expect(unavailable.output).toContain('application completed');
    expect(failedExports).toBeGreaterThan(0);
  } finally {
    await new Promise<void>(done => server.close(() => done()));
  }
}, 120000);
