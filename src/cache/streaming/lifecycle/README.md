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

# `cache/streaming/lifecycle/`

How one invocation moves from prepare to post: the anchor exported between steps, the
bindings and `local-state` documents, the handoff stream and post's exclusive window
([CI invocation anchor](../../../../docs/dev/cache-lifecycle-protocol.md#ci-invocation-anchor-and-cold-reopening),
[invocation bindings and operational capture](../../../../docs/dev/cache-lifecycle-protocol.md#invocation-bindings-and-operational-capture)).

| File                                                               | Purpose                                                                                           |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| [`invocation.ts`](invocation.ts)                                   | Invocation anchor (lifecycle and disabled forms), root rebinding, `OpenedInvocation`.             |
| [`lifecycle-documents.ts`](lifecycle-documents.ts)                 | `bindings`, `local-state` and terminal outcome schemas.                                           |
| [`lifecycle-handoff.ts`](lifecycle-handoff.ts)                     | Handoff header/partition schemas, `HandoffGrammar`, frozen `LifecycleHandoff`, generation checks. |
| [`lifecycle-attempt.ts`](lifecycle-attempt.ts)                     | `PostAttempt`: post's claim, state transitions and terminal outcome.                              |
| [`quiescence.ts`](quiescence.ts)                                   | `ExclusiveWindow`: settles build-tool consumers before post reads the root.                       |
| [`post-admission.ts`](post-admission.ts)                           | Root-binding and window re-checks between post phases.                                            |
| [`prepare-admission.ts`](prepare-admission.ts)                     | Prepare's empty-managed-area admission check.                                                     |
| [`prepare-inputs.ts`](prepare-inputs.ts)                           | Worker contributions and snapshots an aggregator requests.                                        |
| [`dependency-layer-descriptor.ts`](dependency-layer-descriptor.ts) | Gradle read-only seed layer descriptor.                                                           |
| [`dependency-gc-schedule.ts`](dependency-gc-schedule.ts)           | Whether a dependency GC sweep is due or forced.                                                   |
| [`lifecycle-options.ts`](lifecycle-options.ts)                     | `LifecycleOptions`.                                                                               |

## State machine

```text
prepare-pending ──► build-ready ──► post-active ──► completed (terminal outcome)
        └────────► prepare-failed
```

`PostAttempt` claims only `build-ready` (or an already `completed` state, for a repeated
post); `prepare-pending` and `prepare-failed` invocations are never claimed.
Each transition is one revision of `local-state` (see [`../store/`](../store/)).
