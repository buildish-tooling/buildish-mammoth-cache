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

# `cache/streaming/install/`

The installer that changes the live managed tree: restoring base objects, merging worker
contributions and pruning managed content
([install batches and recovery](../../../../docs/dev/cache-lifecycle-protocol.md#install-batches-and-recovery)).

## Pipeline

```text
install-current + install-index   build source and current indexes in scratch (once)
install-plan                      freeze: seal the install plan, hand out FrozenInstall
install-selection                 merge desired vs current into candidates
install-admission                 admit operations; record parents to re-check
install-program                   batch admitted operations
install-execute                   mutate (insert / replace via backup / delete)
install-retire                    remove backups of completed operations
install-carried                   hand the resulting tree to the next plan of the invocation
```

| File                                                 | Purpose                                                               |
| ---------------------------------------------------- | --------------------------------------------------------------------- |
| [`install-scratch.ts`](install-scratch.ts)           | Operation-local append-only record spool addressed by offset.         |
| [`install-index.ts`](install-index.ts)               | Hierarchical source/current indexes (`IndexedNode`), owner bit masks. |
| [`install-current.ts`](install-current.ts)           | Rows for the current-tree index from one live walk.                   |
| [`install-plan.ts`](install-plan.ts)                 | Freezing the plan; `FrozenInstall` receipt.                           |
| [`install-selection.ts`](install-selection.ts)       | Postorder selection pages and `Selection` candidates.                 |
| [`install-admission.ts`](install-admission.ts)       | `InstallAdmission` and `AdmittedParents`.                             |
| [`install-program.ts`](install-program.ts)           | `InstallProgram` batches and `InstallReaders`.                        |
| [`install-execute.ts`](install-execute.ts)           | `executeInstall`: mutation and error aggregation.                     |
| [`install-member.ts`](install-member.ts)             | Member checks against admitted native facts.                          |
| [`install-parents.ts`](install-parents.ts)           | Owned per-install parent ledger.                                      |
| [`install-parent-phase.ts`](install-parent-phase.ts) | In-process dirty-parent tracking during mutation.                     |
| [`install-retire.ts`](install-retire.ts)             | Backup retirement.                                                    |
| [`install-carried.ts`](install-carried.ts)           | `CarriedTree`: the tree an install left, in place of the next walk.   |

## Invariants

- **Index once.** The current tree is walked a single time, during freeze; admission and
  execution reuse the frozen indexes (see the performance rules in `AGENTS.md`). A worker
  install after the base install of the same prepare plans from the tree the base install
  carried forward, walking only intact base directories it reads below.
- **Authority is process-local.** Scratch rows, ledgers and decoded tuples never authorize
  a mutation by themselves; only objects created in this process do.
- **Re-check at mutation.** Roots, parents, kinds and ownership are verified again just
  before each change, so concurrent modification fails the install.
