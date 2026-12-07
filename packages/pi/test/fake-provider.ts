import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function fakeProvider(pi: ExtensionAPI) {
  let count = 0;
  pi.registerProvider("softprobe-test", {
    baseUrl: "http://localhost", apiKey: "fixture", api: "softprobe-test-api",
    models: [{ id: "fixture", name: "Fixture", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 10000, maxTokens: 1000 }],
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const tool = count++ === 0;
      const message = {
        role: "assistant" as const, api: model.api, provider: model.provider, model: model.id,
        content: tool ? [{ type: "thinking" as const, thinking: "I will use bash to print hello-pi." }, { type: "toolCall" as const, id: "fixture-call", name: "bash", arguments: { command: "printf hello-pi" } }] : [{ type: "text" as const, text: "hello-pi" }],
        responseId: tool ? "fixture-response-tool" : "fixture-response-final", responseModel: "fixture-response-model",
        usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 7, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: tool ? "toolUse" as const : "stop" as const, timestamp: Date.now(),
      };
      void (async () => {
        await options?.onPayload?.({ fixture: "request", messages: context.messages }, model);
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: message.stopReason, message });
        stream.end();
      })();
      return stream;
    },
  });
}
