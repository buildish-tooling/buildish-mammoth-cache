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

# `build-tool/`

Everything tool-specific. Two contracts separate it from shared code:

- **`BuildToolAdapter`** ([`types.ts`](types.ts)) is used by prepare before the build:
  cache root, built-in partition presets, hard excludes, provisioning and plain build
  hooks.
- **`BuildToolLifecycle`** ([`lifecycle-types.ts`](lifecycle-types.ts)) is used by the
  streaming engine around an owned invocation: consumer checks before restore, capture
  hooks, post quiescence, hook removal, and optional dependency-seed and OverlayFS
  policies. [`lifecycle.ts`](lifecycle.ts) resolves it lazily from the bound owner's
  build tool, so post never loads the other tool.

The tool supplies evidence and side effects; admission decisions and every cache
mutation stay in [`cache/streaming/`](../cache/streaming/README.md)
([build-tool lifecycle boundary](../../docs/dev/cache-lifecycle-protocol.md#build-tool-lifecycle-boundary)).

| Path                                       | Purpose                                                                |
| ------------------------------------------ | ---------------------------------------------------------------------- |
| [`types.ts`](types.ts)                     | `BuildToolAdapter`, partition presets, provisioning and report shapes. |
| [`lifecycle-types.ts`](lifecycle-types.ts) | `BuildToolLifecycle`, `DependencyLayerPolicy`, `OverlayPolicy`.        |
| [`lifecycle.ts`](lifecycle.ts)             | Lazy lifecycle resolution by tool id.                                  |
| [`gradle/`](gradle/README.md)              | Gradle adapter, lifecycle, wrapper provisioning, build reports.        |
| [`maven/`](maven/README.md)                | Maven adapter and lifecycle.                                           |

Adding a build tool: [contributing](../../docs/dev/contributing.md#adding-a-new-build-tool-adapter)
and [additional build tools](../../docs/dev/build-tools/_index.md).
