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

# `build-tool/maven/`

Cache root: the Maven user home (`~/.m2`). Repository semantics and why some files are
excluded: [Maven cache internals](../../../docs/architecture/maven-cache-internals.md).

| File                           | Purpose                                                                                                               |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| [`adapter.ts`](adapter.ts)     | `MavenBuildToolAdapter`: `repository` and `wrapper-dists` presets, resolver-state excludes; no provisioning or hooks. |
| [`config.ts`](config.ts)       | `maven-user-home` / `MAVEN_USER_HOME` resolution.                                                                     |
| [`lifecycle.ts`](lifecycle.ts) | `mavenLifecycle`: no daemons, no capture hooks.                                                                       |
| [`overlay.ts`](overlay.ts)     | OverlayFS over `repository/` with whole-coordinate-directory capture.                                                 |

Maven has no daemon to stop, so exclusivity relies on the build having exited before
post (the dedicated-root/completed-consumer assumption).
