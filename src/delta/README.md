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

# `delta/`

| File                       | Purpose                                                                                                 |
| -------------------------- | ------------------------------------------------------------------------------------------------------- |
| [`backend.ts`](backend.ts) | `WorkflowArtifactBackend`: upload, list, download and delete workflow artifacts, plus capability flags. |

Distributed workers upload their contribution (a "delta" over the restored base cache)
as one gzip-compressed TAR workflow artifact, uploaded without the provider's zip
wrapper; the aggregator downloads and merges them in prepare, before its
own build. The wire format and merge rules are in the
[delta protocol](../../docs/architecture/delta-protocol.md) and the
[streaming cache protocol](../../docs/dev/cache-protocol.md#worker-transport). The
GitHub implementation is [`ci/github/artifacts.ts`](../ci/github/artifacts.ts).
