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

# `ci/`

CI provider adapters. Only code below `ci/<provider>/` may use provider SDKs or
provider environment variables; everything else sees the neutral types in
[`types.ts`](types.ts) (re-exported by [`index.ts`](index.ts)) and the host and backend
interfaces in [`host/`](../host/README.md), [`cache/backend.ts`](../cache/backend.ts)
and [`delta/backend.ts`](../delta/backend.ts).

| Path                          | Purpose                                                        |
| ----------------------------- | -------------------------------------------------------------- |
| [`types.ts`](types.ts)        | `CiJobContext`, `CiPlatformAdapter`, host-scoped HTTP headers. |
| [`index.ts`](index.ts)        | Type-only barrel.                                              |
| [`github/`](github/README.md) | GitHub Actions implementation and the action entry points.     |

The boundary rules and the steps for adding a provider are in
[CI abstraction](../../docs/architecture/ci-abstraction.md) and
[CI provider portability](../../docs/dev/portability/_index.md).
