import { AgentHarness, InMemorySessionRepo } from '@earendil-works/pi-agent-core';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';

const model = { id: 'harness-model', name: 'Harness fixture', api: 'openai-completions', provider: 'fixture', baseUrl: 'http://localhost', reasoning: true, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 10000, maxTokens: 1000 };
const repo = new InMemorySessionRepo();
const first = await repo.create();
const other = await repo.create();
const firstId = (await first.getMetadata()).id;
const otherId = (await other.getMetadata()).id;

function createHarness(session) {
  let count = 0;
  const models = {
    streamSimple(selectedModel, _context, options) {
      const tool = count++ % 2 === 0;
      const message = {
        role: 'assistant', api: selectedModel.api, provider: selectedModel.provider, model: selectedModel.id,
        responseId: `response-${options.sessionId}-${count}`,
        content: tool ? [{ type: 'thinking', thinking: 'harness reasoning' }, { type: 'toolCall', id: `call-${options.sessionId}-${count}`, name: 'echo', arguments: { text: 'harness argument' } }] : [{ type: 'text', text: 'harness answer' }],
        usage: { input: 4, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 6, cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 } },
        stopReason: tool ? 'toolUse' : 'stop', timestamp: Date.now(),
      };
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => { stream.push({ type: 'start', partial: message }); stream.push({ type: 'done', reason: message.stopReason, message }); stream.end(); });
      return stream;
    },
  };
  return new AgentHarness({ env: {}, session, model, models, systemPrompt: 'harness system', tools: [{ name: 'echo', label: 'Echo', description: 'Echo input', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, execute: async (_id, args) => ({ content: [{ type: 'text', text: `result ${args.text}` }], details: {} }) }] });
}

const one = createHarness(first);
const two = createHarness(other);
await Promise.all([one.prompt('first harness chat'), two.prompt('other harness chat')]);
await one.prompt('second harness turn');
const resumed = await repo.open(await first.getMetadata());
await createHarness(resumed).prompt('resumed harness turn');
const fork = await repo.fork(await first.getMetadata(), {});
const forkId = (await fork.getMetadata()).id;
await createHarness(fork).prompt('forked harness chat');
process.stdout.write(`CHAT_IDS ${JSON.stringify({ firstId, otherId, forkId })}\n`);
