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

# `cache/streaming/observation/`

What post saw: one native capture of the managed root after the build, and the
dependency GC that runs on top of that capture
([frozen observation and GC schemas](../../../../docs/dev/cache-lifecycle-protocol.md#frozen-observation-and-gc-schemas),
[shared GC parent projections](../../../../docs/dev/cache-lifecycle-protocol.md#shared-gc-parent-projections),
[pre-freeze purge configuration](../../../../docs/dev/cache-lifecycle-protocol.md#pre-freeze-purge-configuration)).

| File                                               | Purpose                                                                                     |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| [`observation-capture.ts`](observation-capture.ts) | `captureObservations`: purge, single walk, `observations` stream, index.                    |
| [`capture-tree.ts`](capture-tree.ts)               | `CaptureTree`: per-entry capture decisions and the directory frames reduced into the spool. |
| [`observation-index.ts`](observation-index.ts)     | `ObservationIndex` over the original capture.                                               |
| [`gc-program.ts`](gc-program.ts)                   | GC planning into scratch batches.                                                           |
| [`gc-execute.ts`](gc-execute.ts)                   | GC execution and `GcSurvivorOwner`.                                                         |
| [`gc-metadata.ts`](gc-metadata.ts)                 | Original unit members for GC deletion.                                                      |
| [`partition-summaries.ts`](partition-summaries.ts) | Per-partition diagnostics for logs and the job summary.                                     |
| [`omitted-patterns.ts`](omitted-patterns.ts)       | Bounded grouping of omitted files into path patterns with exact counts.                     |
| [`omitted-report.ts`](omitted-report.ts)           | Omitted-file log group, job-summary section and prefilled issue link.                       |

## Invariants

- **Capture once.** Purge, GC and publication all use the same original capture; none
  re-walks the root.
- **Authority from the capture.** Only the in-process capture (and its `PostAttempt`) can
  run GC or create a survivor owner; reading observation bytes back grants nothing.
- **Failure keeps effects visible.** A failed GC keeps its partial deletions and grants no
  completion; there is no intent or retry format.
