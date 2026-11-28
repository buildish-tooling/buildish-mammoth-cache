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

# `phases/streaming/`

| File                       | Purpose                                                                                                                                        |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| [`prepare.ts`](prepare.ts) | `runStreamingPrepare`: guard claim, disabled/prepare-only paths, restore via `cache/streaming/prepare.ts`, outputs, summary, layer activation. |
| [`post.ts`](post.ts)       | `runStreamingPost`: guard decision, failed-prepare cleanup, dispatch to read-only, worker or base post, build report and partition summaries.  |
| [`state.ts`](state.ts)     | Action state keys for the invocation anchor and layer activation markers.                                                                      |

## Prepare to post

Host state carries only the guard tokens, the encoded invocation anchor and two layer
markers. Post re-derives everything else (model, policy, role, captured state) by
reopening the cache root the anchor names and reading the lifecycle handoff that prepare
wrote there. Post therefore reads no action inputs.

Layer activation is ordered so post can tell how far prepare got: the handoff records a
dependency seed or OverlayFS layer first, then `STREAMING_LAYER_ADVERTISEMENT_STATE` is
saved before the seed path is published, and `STREAMING_LAYER_ACTIVATED_STATE` after
the last output and environment write. Anything short of "activated" makes post settle
the layer without capturing or publishing.

## Failure handling

- After the guard claim, any prepare failure saves `JOB_PREPARE_FAILED_STATE`; post
  then publishes nothing.
- Warnings about retained paths are emitted immediately, not batched, so they survive a
  later cancellation.
- `signal` cancels ordinary work; `cleanupSignal` governs cleanup that must still run
  in post. `assertCurrent` is a synchronous liveness hook checked before externally
  visible effects (the GitHub entry points pass a no-op).
