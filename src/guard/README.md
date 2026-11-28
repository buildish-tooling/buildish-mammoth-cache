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

# `guard/`

| File                                     | Purpose                                                             |
| ---------------------------------------- | ------------------------------------------------------------------- |
| [`job-single-run.ts`](job-single-run.ts) | Allows one Mammoth Cache action per job; decides whether post runs. |

Prepare claims a job-scoped guard file (exclusive create under the runner temp
directory) and records the claim in action state. Post runs the owning lifecycle only
when this invocation holds the claim and prepare did not record a failure; after a
failed prepare, post only settles prepare's own hooks and dependency seed. The guard
deliberately has no provider SDK or build-tool dependency so post can always evaluate
it.
