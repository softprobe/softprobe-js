import { AgentHarness, InMemorySessionRepo } from '@earendil-works/pi-agent-core';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
const model = { id: 'fixture', name: 'Fixture', api: 'openai-completions', provider: 'fixture', baseUrl: 'http://localhost', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 5000, maxTokens: 100 };
const repo = new InMemorySessionRepo();
const session = await repo.create();
const sessionId = (await session.getMetadata()).id;
let call = 0;
const models = { streamSimple(selectedModel) {
  const stream = createAssistantMessageEventStream();
  const message = { role: 'assistant', api: selectedModel.api, provider: selectedModel.provider, model: selectedModel.id, content: [{ type: 'text', text: `answer-${++call}` }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: Date.now() };
  queueMicrotask(() => { stream.push({ type: 'start', partial: message }); stream.push({ type: 'done', reason: 'stop', message }); stream.end(); });
  return stream;
} };
const harness = new AgentHarness({ env: {}, session, model, models });
if (process.env.PI_TEST_END_FAILURE === 'true') {
  let first = true;
  harness.subscribe(event => { if (event.type === 'agent_end' && first) { first = false; throw new Error('listener failed'); } });
  const result = await harness.prompt('first');
  process.stdout.write(`RESULT ${result.stopReason} ${result.errorMessage}\n`);
} else {
  let queued;
  harness.subscribe(event => {
    if (event.type === 'agent_end' && !queued) {
      queued = harness.prompt('second');
      if (process.env.PI_TEST_AWAIT_REENTRANT === 'true') return queued.then(() => undefined);
    }
  });
  await harness.prompt('first');
  await queued;
}
process.stdout.write(`CHAT_ID ${sessionId}\n`);
