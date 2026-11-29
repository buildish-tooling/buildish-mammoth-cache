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

# `cache/`

Cache model and storage seams shared by both build tools. The streaming cache engine
that restores, observes, merges and publishes cache content lives in
[`streaming/`](streaming/README.md); this directory holds the inputs it builds on.

| File                                                 | Purpose                                                                                                                        |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| [`model.ts`](model.ts)                               | Resolves built-in presets plus `cache-partitions` input into ordered `CachePartitionDefinition`s; validates conflict policies. |
| [`glob.ts`](glob.ts)                                 | Matcher for the restricted partition glob dialect, with directory-pruning scopes.                                              |
| [`backend.ts`](backend.ts)                           | `BaseCacheBackend`: restore-newest-by-prefix and immutable save, provider-neutral.                                             |
| [`metadata-paths.ts`](metadata-paths.ts)             | Reserved `.mammoth/v1/...` metadata paths, stored beside the cache root.                                                       |
| [`immutable-workspaces.ts`](immutable-workspaces.ts) | Recognizes Gradle hash-named workspaces that move as complete units.                                                           |
| [`unit-surfaces.ts`](unit-surfaces.ts)               | The table of unit kinds and Gradle workspace surfaces that the kind enum, recognition and markers derive from.                 |
| [`maven-repository.ts`](maven-repository.ts)         | Maven resolver-state files that are never cached.                                                                              |

## Invariants

- Partition ids, globs and policies feed each partition's compatibility key (see
  [cache keys](../../docs/architecture/cache-keys.md)). Changing how
  `createCachePartitions` resolves them changes which partitions jobs can share.
- A surface's `layoutVersion` in `unit-surfaces.ts` is part of the compatibility key of every
  partition that can reach it; bump it with any change to that surface's classification.
- Anything under a `.mammoth` path component is Mammoth metadata, never build-tool
  content (`isCacheMetadataPath`).
- `BaseCacheBackend.restoreCache` returning `undefined` means "unavailable", not
  "absent"; `saveCache` is attempted once and a positive id must mean a finalized save.

`immutable-workspaces.ts`, `unit-surfaces.ts` and `maven-repository.ts` are tool-specific; they
sit here because the streaming engine needs them without loading build-tool adapters.
