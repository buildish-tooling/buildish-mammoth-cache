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

# `cache/streaming/store/`

Invocation-owned metadata storage and the grammars that validate it. Prepare and post
communicate only through what this layer writes under `.mammoth/v1/<invocation>/`
([immutable references](../../../../docs/dev/cache-lifecycle-protocol.md#immutable-references-and-append-prefixes),
[durable replacement](../../../../docs/dev/cache-lifecycle-protocol.md#durable-replacement-and-cursors),
[owned metadata retirement](../../../../docs/dev/cache-lifecycle-protocol.md#owned-metadata-retirement)).

| File                                               | Purpose                                                                                                                          |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| [`owned-store.ts`](owned-store.ts)                 | `OwnedStore`: immutable owned files and references, fixed `current` / `local-state` documents, retirement of self-written files. |
| [`owned-retirement.ts`](owned-retirement.ts)       | Identity-checked deletion of reserved disposable containers and install staging.                                                 |
| [`local-schema.ts`](local-schema.ts)               | Per-invocation schemas for local documents and rows; `LocalCodec`; policy tuple.                                                 |
| [`local-stream.ts`](local-stream.ts)               | Framed local streams: writer, readers, batch reader, per-purpose grammar dispatch.                                               |
| [`local-tree-state.ts`](local-tree-state.ts)       | Grammar for `activity` and `observations` tree streams.                                                                          |
| [`local-install-state.ts`](local-install-state.ts) | Grammar for `install-plan` and `installations` streams.                                                                          |
| [`tree-state.ts`](tree-state.ts)                   | `TreeState` order/bounds checks, complete-unit recognition, `UnitProjection`.                                                    |
| [`buffered-writer.ts`](buffered-writer.ts)         | Budgeted fixed-size write buffer.                                                                                                |

## Invariants

- **Write once, reference by hash.** Everything except the two fixed documents is
  immutable and read back only through a `['ref', purpose, path, bytes, sha]` reference.
- **Fixed documents advance atomically.** `local-state` changes by candidate file plus
  rename, and its revision must increase by exactly one.
- **Streams are accepted at EOF.** Rows read before the `local-end` record is verified are
  provisional.
- **Cleanup authority comes from this process.** Only files this `OwnedStore` wrote or
  admitted can be retired; decoded references never authorize deletion.
