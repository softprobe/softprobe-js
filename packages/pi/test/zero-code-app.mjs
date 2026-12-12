import { Agent } from '@earendil-works/pi-agent-core';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';

function createAgent(sessionId) {
  let count = 0;
  const model = { id: 'fixture-model', name: 'Fixture', api: 'openai-completions', provider: 'fixture', baseUrl: 'http://localhost', reasoning: true, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 10000, maxTokens: 1000 };
  const agent = new Agent({
    sessionId,
    initialState: { model, systemPrompt: 'fixture system', tools: [{ name: 'echo', label: 'Echo', description: 'Echo input', parameters: { type: 'object', properties: { text: { type: 'string' }, api_key: { type: 'string' } }, required: ['text'] }, execute: echo }] },
    streamFn: (selectedModel) => {
      const n = count++;
      const tool = n % 2 === 0;
      const message = {
        role: 'assistant', api: selectedModel.api, provider: selectedModel.provider, model: selectedModel.id,
        responseId: `response-${sessionId}-${n}`,
        content: tool ? [{ type: 'thinking', thinking: 'fixture reasoning' }, { type: 'toolCall', id: `call-${sessionId}-${n}`, name: 'echo', arguments: { text: `argument-${sessionId}`, api_key: 'fixture-secret-value' } }] : [{ type: 'text', text: `answer-${sessionId}` }],
        usage: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 } },
        stopReason: tool ? 'toolUse' : 'stop', timestamp: Date.now(),
      };
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => { stream.push({ type: 'start', partial: message }); stream.push({ type: 'done', reason: message.stopReason, message }); stream.end(); });
      return stream;
    },
  });
  async function echo(toolCallId, args) {
    const endpoint = process.argv[2];
    if (endpoint) {
      const { withPiToolContext } = await import('@softprobe/pi/core');
      const { context, propagation } = await import('@opentelemetry/api');
      const baggage = propagation.createBaggage({ tenant: { value: 'travel' } });
      const response = await context.with(propagation.setBaggage(context.active(), baggage), () =>
        withPiToolContext(agent, toolCallId, () => fetch(endpoint, { method: 'POST' })),
      );
      if (!response.ok) throw new Error('Tool fixture request failed');
      await response.text();
    }
    return { content: [{ type: 'text', text: `result ${args.text}` }], details: {} };
  }
  return agent;
}

const first = createAgent('conversation-a');
const second = createAgent('conversation-b');
if (process.env.PI_TEST_NO_ID === 'true') first.sessionId = undefined;
await Promise.all([first.prompt('first conversation A'), second.prompt('first conversation B')]);
await first.prompt('second conversation A');
first.reset();
if (process.env.PI_TEST_THROWING_ID === 'true') {
  let firstRead = true;
  Object.defineProperty(first, 'sessionId', { configurable: true, get() {
    if (firstRead) { firstRead = false; throw new Error('transient ID lookup failed'); }
    return 'conversation-c';
  } });
} else if (process.env.PI_TEST_BAD_ID === 'true') first.sessionId = 123;
else if (process.env.PI_TEST_DROP_ID === 'true') first.sessionId = undefined;
else if (process.env.PI_TEST_NO_ID !== 'true') first.sessionId = 'conversation-c';
await first.prompt('first conversation C');
if (process.env.PI_TEST_THROWING_ID === 'true') await first.prompt('second conversation C');
process.stdout.write('application completed\n');
