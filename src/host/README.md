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

# `host/`

Provider-neutral interfaces for the CI host: action state between prepare and post,
outputs, exported environment variables, log lines and job summaries. Shared code
depends on these narrow capabilities; `ci/<provider>/` implements them.

| File                     | Purpose                                                                                             |
| ------------------------ | --------------------------------------------------------------------------------------------------- |
| [`types.ts`](types.ts)   | `HostStateStore`, `HostOutputSink`, `HostEnvironment`, `HostReporter`, `ReportSink` and composites. |
| [`timing.ts`](timing.ts) | Routes `util/timing.ts` output to a `HostReporter`.                                                 |

State saved with `HostStateStore` is the only channel from prepare to post. It carries
small markers only: the invocation anchor and layer activation markers
([`phases/streaming/state.ts`](../phases/streaming/state.ts)) and the single-run guard
tokens ([`guard/job-single-run.ts`](../guard/job-single-run.ts)). Everything else lives
in the cache root.
