<!--
Copyright 2026 The Buildish Authors

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
-->

# Source code map

This tree implements the Mammoth Cache GitHub Actions for Gradle and Maven. Every
directory has a `README.md` describing what it owns; start here, then follow the
links downward. Design rationale and wire formats live in `docs/`:

- [Architecture](../docs/architecture/_index.md): cache model, keys, delta exchange,
  CI abstraction, Gradle and Maven cache internals, wrapper provisioning.
- [Streaming cache protocol](../docs/dev/cache-protocol.md), [native base
  protocol](../docs/dev/native-base-protocol.md) and [local lifecycle
  protocol](../docs/dev/cache-lifecycle-protocol.md): authoritative specifications the
  code in [`cache/streaming/`](cache/streaming/README.md) implements. Source comments
  of the form `Protocol: docs/dev/...#section` point at the governing section.
- [Threat model](../docs/threat-model.md): trust boundaries the code relies on.

## Lifecycle in one paragraph

Each action runs twice per job. The **prepare** step (`main`) reads inputs, provisions
the build tool (Gradle wrapper verification), restores the base cache into the build
tool's cache root (Gradle user home or Maven local repository), optionally merges
worker artifacts from dependent jobs, installs build hooks and records an _invocation
anchor_ in action state. The user's build then runs. The **post** step reads the anchor,
removes hooks, waits for build-tool processes to settle, observes which cached files the
build used or produced, and either publishes a new base generation (standalone or
aggregator), uploads a worker artifact (distributed worker) or does nothing (read-only).
Job modes are listed in [`config/types.ts`](config/types.ts) (`JOB_MODES`).

```text
ci/github/<tool>/main.ts ─► phases/streaming/prepare.ts ─► cache/streaming/prepare.ts
            (provider)          (composition, outputs)        (restore, merge, capture setup)
ci/github/<tool>/post.ts ─► phases/streaming/post.ts ─► cache/streaming/{base,worker}-post.ts
                                                            (observe, publish or upload)
```

## Directories

| Directory                             | Owns                                                                                                                                                         |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`ci/`](ci/README.md)                 | CI provider adapters and action entry points (GitHub Actions only today). The only place that touches `@actions/*` SDKs and provider environment variables.  |
| [`phases/`](phases/README.md)         | Provider-neutral prepare/post composition: guards, action outputs, summaries, dispatch by job mode.                                                          |
| [`cache/`](cache/README.md)           | Cache model (partitions, globs), backend interface, metadata paths, and the streaming cache engine in [`cache/streaming/`](cache/streaming/README.md).       |
| [`build-tool/`](build-tool/README.md) | `BuildToolAdapter` interface and its Gradle and Maven implementations: cache roots, presets, hooks, wrapper provisioning, build reports, process quiescence. |
| [`config/`](config/README.md)         | Action input reading, normalization and the public input/output contract.                                                                                    |
| [`delta/`](delta/README.md)           | Workflow-artifact backend interface used for worker artifacts.                                                                                               |
| [`guard/`](guard/README.md)           | Single-run guard preventing duplicate prepare/post executions in one job.                                                                                    |
| [`host/`](host/README.md)             | Host interfaces (logging, state, outputs, environment) and timing hooks.                                                                                     |
| [`util/`](util/README.md)             | Small dependency-free helpers (paths, spawning, HTML, serialization, timing).                                                                                |

## Dependency rules

- Only `ci/<provider>/` imports provider SDKs. Other directories may import the
  provider-neutral types from [`ci/types.ts`](ci/types.ts) (`CiJobContext`,
  `CiPlatformAdapter`) but never `ci/github/`; providers inject concrete hosts and
  backends (see [CI abstraction](../docs/architecture/ci-abstraction.md#provider-boundary-rules)).
- `cache/streaming/` reaches build-tool behavior only through the
  `BuildToolLifecycle` contract ([`build-tool/lifecycle-types.ts`](build-tool/lifecycle-types.ts)),
  resolved lazily by [`build-tool/lifecycle.ts`](build-tool/lifecycle.ts) so post does
  not load the other tool's code.
- `util/` and `host/` hold leaf helpers; their only `src/` dependency is a type import
  from `config/types.ts`.

## Recurring conventions

- **Positional tuples validated by zod.** Persisted and exchanged records (contexts,
  anchors, partitions, handoff headers) are fixed-order tuples, not objects, because
  their canonical encoding is part of the protocol. Field order is documented where the
  schema is defined; code indexes them positionally (`context[7]` is the build tool).
- **`NativeRoot`** ([`cache/streaming/native/native.ts`](cache/streaming/native/native.ts)) is the
  single filesystem access path for cache roots: it binds a directory by identity and
  rejects symlink escapes and concurrent replacement.
- **`WorkingBudget`** ([`cache/streaming/codec/working-budget.ts`](cache/streaming/codec/working-budget.ts))
  bounds in-memory working sets; large inventories spill to operation-local streams.
- **`signal` / `cleanupSignal` / `assertCurrent`** in `LifecycleOptions`: cancellation
  for ordinary work, a separate lifetime for cleanup that must still run, and a
  synchronous liveness assertion checked before externally visible effects.
- **`Failpoint`** parameters exist so tests can interrupt at named crash windows; they
  are no-ops in production.

## Keeping the map current

[`test/source-readmes.test.ts`](../test/source-readmes.test.ts) fails when a `src/`
directory has no `README.md`, when a README does not name every `.ts` file in its
directory, or when a relative README link or a `docs/...md#section` reference in a
source file does not resolve. Update the README in the same change as the code.
