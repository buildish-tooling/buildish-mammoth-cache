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

# `cache/streaming/worker/`

Distributed caching: workers upload their changes as one gzip+TAR workflow artifact; the
aggregator downloads every producer's artifact, merges them in one forward pass and
installs the result before its own build
([worker transport](../../../../docs/dev/cache-protocol.md#worker-transport),
[streaming merge and acceptance](../../../../docs/dev/cache-protocol.md#streaming-merge-and-acceptance)).
The worker's post entry point is [`../worker-post.ts`](../worker-post.ts).

## Worker side (post)

```text
worker-walk       select changed files, units and usage from the post capture
worker-codec      write ordered archive members (worker-state: channels, digests)
worker-package    FrozenWorkerArchive: one upload attempt
worker-service    freeze and upload; artifact named by worker-artifact-identity
```

## Aggregator side (prepare)

```text
worker-service    discover the newest admissible artifact per producer
worker-download   download into isolated staging, verify digest and identity
worker-transport  forward-only gzip+TAR parse
worker-codec      reader state machine        → worker-frontier (one slot per reader)
worker-merge      k-way merge, winners, ordinary reduction (worker-units for whole units)
worker-stage      private staged tree         → worker-native (accepted native index)
worker-incoming   final acceptance and installation via ../install/
worker-activity*  usage validation and union into the selected activity stream
```

| File                                                         | Purpose                                                                   |
| ------------------------------------------------------------ | ------------------------------------------------------------------------- |
| [`worker-artifact-identity.ts`](worker-artifact-identity.ts) | Artifact names, attempts, digests, raw backend scope.                     |
| [`worker-service.ts`](worker-service.ts)                     | Freeze/upload, discovery and download acquisition.                        |
| [`worker-package.ts`](worker-package.ts)                     | `FrozenWorkerArchive` upload state.                                       |
| [`worker-download.ts`](worker-download.ts)                   | `DownloadedWorkerArchive`.                                                |
| [`worker-transport.ts`](worker-transport.ts)                 | gzip+TAR reader.                                                          |
| [`worker-codec.ts`](worker-codec.ts)                         | Archive member writer and reader.                                         |
| [`worker-state.ts`](worker-state.ts)                         | Worker context, channels, membership, sweep evidence, global channel key. |
| [`worker-walk.ts`](worker-walk.ts)                           | `WorkerSources`: contribution selection.                                  |
| [`worker-spool.ts`](worker-spool.ts)                         | Operation-local record spools.                                            |
| [`worker-activity.ts`](worker-activity.ts)                   | Per-archive usage validation.                                             |
| [`worker-activity-union.ts`](worker-activity-union.ts)       | Usage union into the aggregator's activity stream.                        |
| [`worker-frontier.ts`](worker-frontier.ts)                   | Per-reader rendezvous slot.                                               |
| [`worker-merge.ts`](worker-merge.ts)                         | k-way merge of worker archives.                                           |
| [`worker-units.ts`](worker-units.ts)                         | Complete-unit arbitration.                                                |
| [`worker-stage.ts`](worker-stage.ts)                         | Private staging tree.                                                     |
| [`worker-native.ts`](worker-native.ts)                       | Accepted native index of the staged tree.                                 |
| [`worker-incoming.ts`](worker-incoming.ts)                   | Acceptance and installation of a merge.                                   |

## Invariants

- **One parse per archive.** Each download is decompressed and parsed once, forward only;
  a failed merge grants no replay.
- **Nothing live until acceptance.** Merging writes only to private staging; the live
  tree changes only through the installer after every archive was fully accepted.
- **One upload attempt.** A worker uploads its frozen archive once; an unconfirmed upload
  keeps the file and reports its path.
