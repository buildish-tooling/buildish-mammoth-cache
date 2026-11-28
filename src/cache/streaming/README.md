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

# `cache/streaming/`

The streaming cache engine: everything between "the phase decided to use the cache" and
bytes on disk or in the provider cache. `phases/streaming/` calls the four entry points
at this level; the subdirectories are layers they compose.

Start with the protocol documents. Code comments link into them rather than repeating
them:

- [cache lifecycle protocol](../../../docs/dev/cache-lifecycle-protocol.md): invocation,
  handoff, capture, GC and install rules.
- [native base protocol](../../../docs/dev/native-base-protocol.md): base objects,
  identities and generation records.
- [cache protocol](../../../docs/dev/cache-protocol.md): encoding, worker transport and merge.

## Entry points

| File                                           | Called from                   | Purpose                                                                             |
| ---------------------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------- |
| [`prepare.ts`](prepare.ts)                     | `phases/streaming/prepare.ts` | `prepareStreaming`: restore, merge workers, install, hooks, handoff.                |
| [`base-post.ts`](base-post.ts)                 | `phases/streaming/post.ts`    | `postStreamingBase`: capture, GC, publish a generation.                             |
| [`worker-post.ts`](worker-post.ts)             | `phases/streaming/post.ts`    | `postStreamingWorker`: capture and upload the worker archive; failed-layer cleanup. |
| [`passive-lifecycle.ts`](passive-lifecycle.ts) | both phases                   | Read-only post and disabled-cache root check.                                       |

## Layers

Listed from foundation to feature. `codec/` and `native/` import nothing from the
layers above them ([layering test](../../../test/cache/streaming/layering.test.ts)
enforces this); higher up, imports are not strictly layered: for example
`store/local-schema.ts` composes the `lifecycle/` document schemas.

| Directory                      | Layer                                                                             |
| ------------------------------ | --------------------------------------------------------------------------------- |
| [`codec/`](codec/)             | Canonical encoding, schemas, model, identities, budgets and path helpers. No I/O. |
| [`native/`](native/)           | Identity-checked filesystem access and walks.                                     |
| [`store/`](store/)             | Invocation-owned metadata: references, fixed state, local streams.                |
| [`lifecycle/`](lifecycle/)     | Anchor, bindings, `local-state` machine, handoff, exclusive window.               |
| [`overlay/`](overlay/)         | Optional Linux OverlayFS capture.                                                 |
| [`metadata/`](metadata/)       | Base objects and generations: restore and publication.                            |
| [`observation/`](observation/) | Post's single capture and dependency GC.                                          |
| [`install/`](install/)         | Shared installer that changes the live tree.                                      |
| [`worker/`](worker/)           | Worker archives: upload, download, merge, acceptance.                             |

## Cross-cutting conventions

- **Positional tuples.** Persisted records are arrays with a string tag and version;
  layouts are documented at each schema.
- **Process-local authority.** Capabilities (an opened invocation, a frozen install, a
  capture index) are objects created in this process, often tracked in a `WeakSet`. Data
  read back from disk never grants them.
- **Work counters.** `NativeWork`, `WalkWork` and similar counters exist for
  operation-count tests, not behavior.
- **Failpoints.** `store.fail('<name>')` marks crash windows that tests interrupt.
