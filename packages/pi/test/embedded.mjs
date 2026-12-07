import { createAgentSession, DefaultResourceLoader, SessionManager } from '@earendil-works/pi-coding-agent';
import softprobePi from '../dist/index.js';
import { resolve } from 'node:path';
const cwd = process.cwd();
const loader = new DefaultResourceLoader({ cwd, agentDir: process.env.PI_CODING_AGENT_DIR, additionalExtensionPaths: [resolve('test/fake-provider.ts')], extensionFactories: [softprobePi] });
await loader.reload();
const { session } = await createAgentSession({ resourceLoader: loader, sessionManager: SessionManager.inMemory() });
try {
  await session.bindExtensions({});
  const model = session.modelRuntime.getModel('softprobe-test', 'fixture');
  if (!model) throw new Error('Fixture model was not registered');
  await session.setModel(model);
  await session.prompt('Use bash to print hello-pi');
  process.stdout.write(session.getLastAssistantText() ?? '');
  await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
} finally {
  session.dispose();
}
