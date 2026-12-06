# 覆盖轴矩阵：PR 1a 统一传播与 OTel 零冲突共存（`@softprobe/tracing` + `@softprobe/vercel-ai-sdk`）

- **基线提交**：`origin/main` @ `e28dc12`
- **对齐规范**：`contracts/fixtures/propagation-v1.json`（`softprobe.propagation.v1`）
- **适用包**：`@softprobe/tracing`、`@softprobe/vercel-ai-sdk`

---

## 一、核心行为轴表（STEP 2 验收单）

| # | 这次动哪条轴 | 谁在消费它（开工前 grep 核实） | 夹具/单测里有没有这条轴的形状 |
|---|---|---|---|
| **1** | **宿主轴（无上下文路径）**：未开启回放/无 Softprobe 上下文时的普通请求与库调用 | 宿主 Node 应用、`http`/`https`/`fetch` 出站钩子（`packages/vercel-ai-sdk/src/integration.ts`）、`SoftprobeClient` 构造器（`packages/tracing/src/client.ts`） | **原无 → 本次必补**：验证 `new SoftprobeClient()` 不调用 `setGlobalTracerProvider`/`setGlobalPropagator`/`setGlobalContextManager`，`fetch`/`http.request` 在无活跃上下文时不改写、不分配多余头、零异常 |
| **2** | **宿主轴（录制路径零副作用）**：客户已注册全局 OTel（如 `NodeSDK` + 自定义 B3 Propagator + `AsyncLocalStorageContextManager`）时的正反初始化顺序与 `shutdown()` | 宿主已有 OTel SDK、`packages/tracing/src/client.ts`、`packages/tracing/src/observation.ts`、`packages/vercel-ai-sdk/src/integration.ts` | **原无 → 本次必补**：① Softprobe 先于/晚于客户 `NodeSDK` 初始化，验证客户全局 Provider/Propagator/ContextManager 不被抢占或卸载；② Softprobe 私有 Span 不进客户全局 `context`（客户自动插桩子 Span 不挂到 Softprobe 不可见父节点下） |
| **3** | **宿主轴（回放路径透传与隔离）**：含 `tracestate: sp=mode:replay\|full-replay;tid:...;rid:...;sg:...` 与 `X-SP-Replay-Sig` 的回放请求穿过 Node/AI 服务 | `packages/tracing/src/propagation.ts`、`packages/vercel-ai-sdk/src/integration.ts`、下游 `sp-agent-java`、`thelake` / `explorer` | **原无 → 本次必补**：① 服务端 JS SDK 原样保留透传 `mode`/`rid`/`cs`/`sg`/`fl`/`dp`/未知子键与 `X-SP-Replay-Sig`；② Blackbox Span 保持 W3C `traceparent` 的 `traceId`（不被 `sp=tid` 劫持），仅将 `sp.record.trace_id`/`sp.replay.id`/`sp.mode`/`sp.upstream.sid` 写为只读属性 |
| **4** | **`sp-tracestate` 编解码与 W3C 裁剪**：解析/合并 `sp=` 子键、保留未知子键与外家条目、超 32 条 / 512B 裁剪且**永不丢 `sp=`** | `packages/tracing/src/sp-tracestate.ts`、`packages/tracing/src/propagation.ts`、`packages/vercel-ai-sdk/src/integration.ts`、未来 `web-record`/`e2e` | **原无 → 本次必补**：直驱 `contracts/fixtures/propagation-v1.json` 全部 `ts-01`~`ts-04` 向量（含 >128B 外家优先裁剪、32 条上限裁剪、`mode` 缺省即录制、未知子键 `x_new` 与全链路 `sg/fl/dp` 完整保留） |
| **5** | **独立 `AsyncLocalStorage` 全入口收口与 4 级父子优先级** | `withExtractedHeaders`、`withAttributes`、`injectTraceHeaders`、`withObservationContext`、`SoftprobeClient.tracer`（`startSpan`/`startActiveSpan`）、`BaggageSessionSpanProcessor`、`packages/langchain`、`packages/opencode-plugin`、`packages/vercel-ai-sdk` | **原缺 4 级对照 → 本次必补**：① ALS 栈顶优先（防父子跨 trace）；② ALS 空时入站 W3C 优先于客户 B3 Span（保浏览器→Node 边）；③ 无入站时动态继承客户活跃 OTel `traceId`（不改客户 context）；④ 全空时建新根；⑤ `baggage(sp.session.id)` 独立合并传递 |
| **6** | **出站 `traceparent` 礼让不覆盖 + `baggage` 合并（含 `string[]` 数组头）** | `injectTraceHeaders`（`packages/tracing/src/propagation.ts`）、`patchGlobalFetch` & `withInjectedNodeHeaders`（`packages/vercel-ai-sdk/src/integration.ts`） | **原有漏洞 → 本次必补**：① 已有 `traceparent` 时绝不覆盖，且**仍正常合并 `baggage` 与 `tracestate(sp=)`**；② Node `string[]` 数组头仍合并 `baggage`/`tracestate`（修 `:246` 提前 return）；③ 无 `traceparent` 且 ID 合法时按 W3C §4.2 补写；④ 非法/老格式 `SP-10-4-...` 不写 `traceparent` |
| **7** | **客户已有 OTel 显式集成接口**：`wrapPropagator(customerPropagator)` 与 `createSoftprobeSpanProcessor()` | 已有 OTel `NodeSDK` 的用户应用、`packages/tracing/src/index.ts` | **原无 → 本次必补**：① `wrapPropagator(b3Propagator)` 保留 B3 头且追加 `tracestate(sp=)`/`baggage`/`X-SP-Replay-Sig` 不碰 `traceparent`；② `createSoftprobeSpanProcessor()` 挂入客户 `NodeTracerProvider` 能正常标注 `sp.session.id` 与 `sp.*` 关联属性 |
| **8** | **既有消费者兼容性**（`@softprobe/langchain`、`@softprobe/opencode-plugin`、`@softprobe/web-record`、`@softprobe/e2e`、`@softprobe/vercel-ai-sdk`） | 全仓 `packages/*`（已 grep 全部 12 处 import 点） | 既有 `client.test.ts`、`baggage-propagation.test.ts`、`openai.test.ts`、`vercel-ai-sdk/tests/integration.test.ts`、`langchain`、`opencode-plugin` 全量回归 |

---

## 二、兄弟实现对齐表（对照 `sp-agent-java` `origin/feat/fulllink` `SpTraceStateCodec.java`）

| 兄弟实现有什么（`SpTraceStateCodec.java`） | 本 TS 实现（`sp-tracestate.ts`）有没有 | 说明 / 取舍 |
|---|---|---|
| `VENDOR_KEY = "sp"`，分隔符 `;` / `:` | ✅ 有 | 逐字节一致 |
| 已知键 `mode`、`tid`、`rid`、`cs`、`sid`、`sg`、`fl`、`dp` | ✅ 有 | 全部支持，含 `origin/feat/fulllink` 新增的 `sg` |
| 未知子键保留 | ✅ 有（增强） | TS 侧用有序键值对 `Map`/数组完整保留任意未知子键（超前兼容未来新增键） |
| `extractSpEntry` 忽略空白、处理多段逗号列表与重复 header 数组 | ✅ 有 | 支持 `string` 与 `string[]` |
| `upsertSpEntry` 将 `sp=` 置首位、保留外家相对顺序 | ✅ 有 | 严格遵守 W3C §3.5 |
| W3C §3.3.1.2 32 条上限裁剪（从尾部删外家，永不删 `sp=`） | ✅ 有 | 对齐 `SpTraceStateCodec.java:176-178` |
| W3C §3.3.1.5 512 字节目标裁剪（先删 >128 字符外家，再从尾部删外家，**永不删 `sp=`**） | ✅ 有 | 对齐 `SpTraceStateCodec.java:159-187` |
| 无 `mode` 严格等价于录制态（绝不按 `sid` 猜回放） | ✅ 有 | 对齐 `SpTraceStateCodec.java:45-59` |
| W3C `traceId`（32 hex 非全 0）/ `spanId`（16 hex 非全 0）合法性校验，拒绝老 `SP-10-4-...` 拼进 `traceparent` | ✅ 有 | 对齐 `TraceContextPropagator.java:150-167` |
| `excludeMock` / `includeMock` 从 `X-SP-*` 独立头解析 | ❌ 不要 | 仅 Java 后端 Mock 引擎使用，JS/Py 服务端不解析 Mock 排除名单 |

---

## 三、全仓消费者影响矩阵（grep 实证）

- `packages/tracing/src/*`：内部模块互调（`client.ts`、`observation.ts`、`propagation.ts`、`sp-tracestate.ts`、`index.ts`、`openai.ts`）
- `packages/vercel-ai-sdk/src/integration.ts`：导入 `SoftprobeClient`、`SP_REPLAY_SIG_HEADER`、`buildOutgoingSoftprobeHeaders`、`extractTraceContext`、`getPropagatedAttributes`、`getSoftprobeAlsState`、`isGlobalSoftprobePropagatorActive`、`isGlobalSoftprobeProviderActive`、`isNoopGlobalTracerProvider`、`isValidTraceparentHeader`、`mergeBaggageHeaderValues`、`withAttributes`、`withExtractedHeaders`
- `packages/langchain/src/CallbackHandler.ts` & `instrument.ts`：导入 `SoftprobeClient`、`normalizeToolCalls`、`normalizeToolDefinitions`、`resolveRunIdentity` 等
- `packages/opencode-plugin/src/softprobe.ts` & `config.ts`：导入 `SoftprobeClient`、`resolveSoftprobeConfigFromEnv`、`root: true` 分离根 session
- `packages/web-record/src/sdk.ts`、`browser-runtime.ts`、`types.ts`：仅导入 `@softprobe/tracing/config` 与类型（零受影响，留 PR 1b 独立改造）
- `packages/e2e/src/types.ts`：仅导入 `JsonValue` 类型（零受影响）
