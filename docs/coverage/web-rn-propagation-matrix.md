# 覆盖轴矩阵：PR 1b 浏览器与移动端统一传播与 OTel 零冲突共存（`@softprobe/web-record` + `@softprobe/react-native`）

- **基线提交**：`origin/main` @ `79e9e0d`（含 PR 1a #66）
- **对齐规范**：`contracts/fixtures/propagation-v1.json`（`web-01` ~ `web-04`、`ts-02`、`ts-03`）与 `docs/phase0-web-record-otel-spike.md`
- **适用包**：`@softprobe/web-record`、`@softprobe/react-native`（零修改 `@softprobe/tracing`，消除跨包版本漂移风险）

---

## 一、核心行为轴表（STEP 2 验收单）

| # | 这次动哪条轴 | 谁在消费它（开工前 grep 核实） | 夹具/单测里有没有这条轴的形状 |
|---|---|---|---|
| **1** | **宿主轴（无上下文 / 非追踪域名路径）**：请求目标不在 `apiOrigins` / `propagateTraceHeaderCorsUrls` 或命中 OTLP `collectorUrl`、或 `suppressTracing` 激活时 | `packages/web-record/src/http-body-capture.ts`、`packages/web-record/src/otlp-exporter.ts`、`packages/react-native/src/fetch-instrumentation.ts`、`packages/react-native/src/xhr-instrumentation.ts` | **原缺完整守卫 → 本次必补**：验证非白名单 URL 与 OTLP 上报请求零 Span、零改写请求头、不分配 `Headers`、同步抛错不二次调用原 `fetch`/`XHR`；`RecordSdk.init()` 不调用任何全局 `setGlobalTracerProvider`/`setGlobalPropagator`/`setGlobalContextManager` |
| **2** | **宿主轴（录制路径零副作用 & 客户 OTel 正反序共存）**：页面或 App 已有客户 OTel（`@opentelemetry/sdk-trace@2.x` / `NodeSDK` / Datadog RUM / Sentry）时的正反初始化顺序与 `shutdown()` | `packages/web-record/src/browser-runtime.ts`、`packages/web-record/src/sdk.ts`、`packages/react-native/src/index.ts` | **原有硬冲突（`startTracesSdk` 双向锁死/断数）→ 本次必补**：① 客户 OTel 先加载再调 `createBrowserRuntime()`，`web-record` 私有导出器仍完整收到 Span（不再为 0）且不泄露进客户 Provider；② `web-record` 先加载再让客户注册全局 Provider/Propagator/ContextManager 全部返回 `true`，且 `web-record.shutdown()` 不卸载客户全局 Provider；③ 不篡改复用无 body `Request` 对象，不覆写客户已写入的合法 `traceparent` |
| **3** | **宿主轴（回放安全红线 `web-04`）**：浏览器与 React Native 端严禁读取、保留、合成或透传回放控制键与签名头 | `packages/web-record/src/http-body-capture.ts`、`packages/react-native/src/fetch-instrumentation.ts`、`packages/react-native/src/xhr-instrumentation.ts` | **原无 → 本次必补**：即使入参/已有 `tracestate` 中含不可信 `sp=mode:replay;rid:forged-rid;cs:1;sg:s1` 或 `X-SP-Replay-Sig`，`web-record`（fetch + XHR）与 `react-native`（fetch + XHR）写出的 `sp=` 仅包含 `tid:<traceId>;sid:<spanId>`（剥离全部回放控制键，保留外家 vendor 如 `dd=s:1`），且绝不注入或透传 `X-SP-Replay-Sig` |
| **4** | **`web-record` URL 感知 CORS 门控（`web-01` / `web-02`）**：同源与跨域对 `traceparent` / `tracestate(sp=)` / `baggage(sp.session.id)` 的差异化注入 | `packages/web-record/src/http-body-capture.ts`、`packages/web-record/src/browser-runtime.ts`、`packages/web-record/src/types.ts`、`packages/web-record/src/sdk.ts` | **原缺 `tracestate` 门控 → 本次必补**：① 同源 fetch & XHR 注入 `traceparent` + `tracestate(sp=tid:...;sid:...)` + `baggage(sp.session.id)`（`web-01`）；② 跨域请求命中 `apiOrigins`/`propagateTraceHeaderCorsUrls` 但未命中 `propagateTracestateCorsUrls` 时**仅写 `traceparent`、严禁写 `tracestate` 与 `baggage`**（`web-02` 防止 CORS preflight 失败）；③ 跨域请求命中 `propagateTracestateCorsUrls` 时按 W3C 规则合并写入 `tracestate(sp=)` |
| **5** | **客户 `traceparent` 礼让与 `traceId` 继承（`web-03`）**：`web-record`（fetch + XHR）与 `react-native`（fetch + XHR）遇到已有合法 `traceparent` 时 | `packages/web-record/src/http-body-capture.ts`、`packages/react-native/src/fetch-instrumentation.ts`、`packages/react-native/src/xhr-instrumentation.ts` | **原必覆写 / 断 `traceId` → 本次必补**：① 保留原合法 `traceparent`（含未来 W3C `01..fe` 版本，拒绝 `00-...-junk`/`ff-...`/全零值）；② Softprobe 私有 HTTP Client Span（及其 `softprobe.http.body.capture` 子 Span）继承原 `traceparent` 的 `traceId` 与 `parentSpanId`；③ `tracestate(sp=)` 中 `tid` 与 `sid` 与当前 Span 对齐 |
| **6** | **`react-native` `fetch` + `XHR` `tracestate(sp=)` 与 `baggage` 单次合并、干净卸载** | `packages/react-native/src/fetch-instrumentation.ts`、`packages/react-native/src/xhr-instrumentation.ts`、`packages/react-native/src/http-helpers.ts` | **原缺 `tracestate` 且 `fetch` 覆写 `traceparent`、`XHR` 重复写 `baggage` → 本次必补**：① `fetch` + `XHR` 均写入 `tracestate(sp=tid:...;sid:...)`（遵循 W3C 32/512/>128 裁剪且永不丢 `sp=`）；② `XHR` 缓冲 `tracestate`/`baggage` 单次合并写入，避免重复 header；③ `uninstall()` 完整还原原型与全局 `fetch` |
| **7** | **浏览器构建产物与 CSP 合规**（`dist/index.js` & `dist/browser.js`） | `packages/web-record/scripts/build.mjs`、`packages/web-record/package.json`、`packages/tracing/package.json` | 既有 `csp-bundle.test.ts` + 新增产物断言：确认 `dist/browser.js` 不含 `startTracesSdk`、不含 Node 内置模块导入、无 `setAttribute("style")` CSP 违规 |
| **8** | **既有消费者兼容性**（`sdk.ts`、`semantic-actions.ts`、`multi-page-unload.ts`、`otlp-exporter.ts`、`react-native.test.ts`） | `packages/web-record/tests/*`、`packages/react-native/tests/*`、`packages/e2e` | 全量既有 51 条 `web-record` 单测 + 6 条 `react-native` 单测零回归，含 `causedTraces`、`url.template`、JSON 脱敏、`sessionStorage` unload spill、会话自动发现 |

---

## 二、客户端与服务端 `sp-tracestate` 安全策略对齐表

| 能力 | 服务端 SDK（`@softprobe/tracing` PR 1a） | 客户端 SDK（`@softprobe/web-record` & `@softprobe/react-native` PR 1b） |
|---|---|---|
| `sp=tid:<32hex>;sid:<16hex>` 写入 | ✅ | ✅（`web-record` 仅限同源或命中 `propagateTracestateCorsUrls`） |
| 保留外家 vendor（如 `dd=s:1`）并把 `sp=` 置首 | ✅ | ✅ |
| W3C 32 条 / 512B（先删 >128B 外家）裁剪且永不丢 `sp=` | ✅ | ✅ |
| 保留 / 透传 `mode`、`rid`、`cs`、`sg`、`fl`、`dp` | ✅（原样透传） | ❌ **严禁**（浏览器/移动端不可信，强制剥离，只发 `tid` + `sid`） |
| 透传 `X-SP-Replay-Sig` | ✅（原样透传） | ❌ **严禁**（绝不读取、合成、注入或转发） |
| 覆写已有合法 `traceparent` | ❌ 严禁 | ❌ 严禁（并采纳其 `traceId`） |

---

## 三、全仓消费者影响矩阵（grep 实证）

- `packages/tracing`：零改动（`web-record` 与 `react-native` 均内联纯浏览器/Hermes 精简 `sp=tid;sid` 编解码，杜绝 `@softprobe/tracing: "*"` 下的子路径版本漂移风险）
- `packages/web-record/src/browser-runtime.ts`、`http-body-capture.ts`、`sdk.ts`、`types.ts`、`session-state.ts`：对外导出 `RecordSdk` 与全部类型兼容，新增可选配置 `propagateTraceHeaderCorsUrls`、`propagateTracestateCorsUrls`、`registerGlobalProvider`
- `packages/web-record/src/browser.ts`、`semantic-actions.ts`、`otlp-exporter.ts`、`unload-queue.ts`、`span-lifecycle.ts`：零破坏性接口变动（`browserRuntime.tracer`、`onHttpSpanStart`、`onHttpSpan`、`__original` 旁路保持完全一致）
- `packages/react-native/src/fetch-instrumentation.ts`、`xhr-instrumentation.ts`、`http-helpers.ts`、`types.ts`：对外导出 `initSoftprobeReactNative`、`installSoftprobeReactNative`、`instrumentReactNativeFetch`、`instrumentReactNativeXhr` 零破坏性变动，新增可选 `propagateTracestateCorsUrls`（默认对已允许 `apiOrigins` 写入干净 `sp=tid;sid`，移动端无浏览器 CORS preflight 限制但仍支持配置控制）
- `packages/e2e`：仅在测试中通过浏览器注入 `web-record` / 模拟 RN，保持 `url.full`、`url.template`、`sp.session.id`、`causedTraces`、低基数 `span.name` 完全兼容
