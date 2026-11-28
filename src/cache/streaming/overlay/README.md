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

# `cache/streaming/overlay/`

Optional Linux OverlayFS capture. Prepare mounts a private upper/work layer over the
prepared home (Gradle) or `repository/` (Maven); post lists the upper layer to find
changes instead of walking the whole cache, then unmounts and retires the layers
(overlay paragraphs of
[invocation bindings and operational capture](../../../../docs/dev/cache-lifecycle-protocol.md#invocation-bindings-and-operational-capture)).

| File                                   | Purpose                                                                                               |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| [`overlay.ts`](overlay.ts)             | Overlay descriptor, eligibility, activation, verification, capture projection, whiteouts, retirement. |
| [`overlay-mount.ts`](overlay-mount.ts) | `OverlayMountDriver` backed by `/usr/bin/mount`, `umount` and `chown` (optionally `sudo -n`).         |
