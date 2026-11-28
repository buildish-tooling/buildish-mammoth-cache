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

# `phases/`

Provider-neutral composition of the two action steps. Entry points in
[`ci/github/<tool>/`](../ci/github/README.md) inject hosts, backend factories and the
build-tool adapter; the phases decide what runs and report outcomes, and delegate
cache work to [`cache/streaming/`](../cache/streaming/README.md).

| Path                                | Purpose                                          |
| ----------------------------------- | ------------------------------------------------ |
| [`streaming/`](streaming/README.md) | Prepare and post for the streaming cache engine. |

Rules: no imports from `ci/github/`, no provider environment variables, no provider
fallbacks ([CI abstraction](../../docs/architecture/ci-abstraction.md#what-must-not-be-in-srcphases)).
