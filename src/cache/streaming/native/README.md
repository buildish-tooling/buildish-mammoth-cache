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

# `cache/streaming/native/`

The only way streaming code touches cache roots. Every read, walk and rename checks
native identities so that symlinks, replaced directories and concurrent writers cause a
failure rather than redirected or torn I/O
([native identity and evidence](../../../../docs/dev/cache-lifecycle-protocol.md#native-identity-and-evidence)).

| File                                           | Purpose                                                                                                                                                   |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`native.ts`](native.ts)                       | `NativeRoot` binding and path resolution (including the external `.mammoth` control directory), `NativeIdentity` comparisons, `Failpoint`, work counters. |
| [`native-walk.ts`](native-walk.ts)             | Bounded, ordered, identity-checked tree walk with pruning, intact directories, OverlayFS listings and pre-freeze purge.                                   |
| [`native-read-phase.ts`](native-read-phase.ts) | Reads files under a checked parent chain (frozen preimages).                                                                                              |
| [`native-operation.ts`](native-operation.ts)   | `NativeOperationOptions` and aggregated cleanup.                                                                                                          |
| [`abort.ts`](abort.ts)                         | Abort-aware promise and async-iterator wrappers.                                                                                                          |

## Invariants

- **Bind by identity.** A `NativeRoot` remembers the root's `NativeIdentity`;
  `verifyRoot` fails if the directory was replaced (or, with OverlayFS, if the mount
  changed).
- **Control directory.** `.mammoth/...` paths map to `<parent>/.mammoth.<sha256(root)>`,
  which must be a directory owned by the current user, not group/world-writable and on
  the same device as the root.
- **No symlinks are followed.** Identities are taken with `lstat`, and files are opened
  with `O_NOFOLLOW` and re-checked.
- **Work is counted.** `NativeWork` and `WalkWork` counters let tests assert operation
  bounds (see the performance rules in `AGENTS.md`).
