# softprobe-js

TypeScript/Node SDKs for [Softprobe](https://softprobe.ai) observability and testing.

This repository is part of the Softprobe Blackbox ecosystem alongside public sibling repositories [`softprobe/blackbox`](https://github.com/softprobe/blackbox) and [`softprobe/thelake`](https://github.com/softprobe/thelake). Language-neutral telemetry contracts live in [Blackbox’s Explorer source](https://github.com/softprobe/blackbox/tree/main/explorer/contracts).

## Packages

| Package | Description |
| --- | --- |
| [`@softprobe/tracing`](packages/tracing) | Core Softprobe tracing SDK |
| [`@softprobe/langchain`](packages/langchain) | LangChain callback handler |
| [`@softprobe/vercel-ai-sdk`](packages/vercel-ai-sdk) | Vercel AI SDK telemetry |
| [`@softprobe/opencode-plugin`](packages/opencode-plugin) | OpenCode coding-agent plugin |
| [`@softprobe/pi`](packages/pi) | Pi coding-agent extension |
| [`@softprobe/opencode-blackbox`](packages/opencode-blackbox) | OpenCode plugin for Softprobe Blackbox |
| [`@softprobe/blackbox`](packages/blackbox) | CLI for initializing Softprobe Blackbox telemetry |
| [`@softprobe/react-native`](packages/react-native) | React Native and Expo telemetry and semantic action capture |
| [`@softprobe/web-record`](packages/web-record) | Browser session recording (rrweb → OTLP) |
| [`@softprobe/e2e`](packages/e2e) | Browser and mobile end-to-end testing SDK |
| [`@softprobe/injection`](packages/injection) | Node test driver for Arex dependency responses and delivery verification |

## Examples

Runnable samples that follow the public Agent QA docs:

- [`examples/basic`](examples/basic) — `SoftprobeClient.fromEnv()`
- [`examples/langchain`](examples/langchain) — env auto / `instrument()` + app `thread_id`

Python: [`softprobe/softprobe-py` examples](https://github.com/softprobe/softprobe-py/tree/main/examples).

See [`examples/README.md`](examples/README.md). Docs: [LangChain install](https://docs.softprobe.ai/en/agent-qa/langchain).

## Develop

Use Node.js 24.15 or later for the workspace tests. See the [injection quickstart](packages/injection)
to build and install the driver with its matching test adapters from source.

```bash
npm install
npm run build
npm test
```

## Release

1. Create a GitHub release with tag `vX.Y.Z` (for example `v0.1.0`).
2. [`.github/workflows/release.yml`](.github/workflows/release.yml) publishes
   all packages via npm Trusted Publishing (OIDC) — no npm token.

For the package map and release verification checklist, see
[`docs/releases/feature-map.md`](docs/releases/feature-map.md) and
[`docs/releases/verification.md`](docs/releases/verification.md).

Requires a Trusted Publisher on **each** package pointing at this repo and
workflow filename exactly `release.yml` (case-sensitive). Configurations
created after 2026-05-20 must also allow the publish action.

For the first `@softprobe/injection` publish, use a prerelease version and
the `bootstrap` dist-tag. Set its optional `@softprobe/e2e` peer to the
planned SDK release version. The current registry build of
`@softprobe/e2e@0.3.0` lacks the required bindings. Configure Trusted
Publishing before the first coordinated release.

For example, run the following in a disposable checkout with `VERSION`
set to the planned stable version, without the `v` prefix.

```bash
npm ci && npm run build
cd packages/injection
npm pkg set "version=${VERSION:?}-bootstrap.0" "peerDependencies.@softprobe/e2e=$VERSION"
npm publish --tag bootstrap --access public --provenance=false
```

When adding another **brand-new package** to the workspace, perform its first publish
manually once from a workstation before cutting a GitHub release (npm Trusted
Publishing cannot be configured until the package exists on npm, and
`publishConfig.provenance` blocks local publishes unless explicitly bypassed):

```bash
npm ci && npm run build
cd packages/<new-package>
npm publish --access public --provenance=false
```

Then configure the Trusted Publisher (`softprobe/softprobe-js`, `release.yml`)
for that package on npmjs.com before tagging the release.
