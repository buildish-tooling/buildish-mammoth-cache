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

# `build-tool/gradle/`

Cache root: the Gradle user home. Partition layout and portability reasoning:
[Gradle cache internals](../../../docs/architecture/gradle-cache-internals.md).

## Prepare (adapter)

| File                            | Purpose                                                                               |
| ------------------------------- | ------------------------------------------------------------------------------------- |
| [`adapter.ts`](adapter.ts)      | `GradleBuildToolAdapter`: presets, hard excludes, wrapper provisioning, capture hook. |
| [`config.ts`](config.ts)        | Gradle input normalization: wrapper selection, `gradle-user-home`, `setup-java`.      |
| [`wrapper/`](wrapper/README.md) | Wrapper validation, download and signature verification.                              |

## Lifecycle

| File                                                           | Purpose                                                                                  |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| [`lifecycle.ts`](lifecycle.ts)                                 | `gradleLifecycle`: daemon check before restore, capture hooks, quiescence, hook removal. |
| [`lifecycle-capture.ts`](lifecycle-capture.ts)                 | Installs the init script with operational registration.                                  |
| [`registrations.ts`](registrations.ts)                         | Registration directory and sticky failure record paths.                                  |
| [`consumers.ts`](consumers.ts)                                 | Post quiescence: seal registrations, stop each installation, verify no daemons remain.   |
| [`stop-client.ts`](stop-client.ts)                             | Bounded owned `gradle --stop` process tree.                                              |
| [`process-inspection.ts`](process-inspection.ts)               | Linux and Windows daemon detection; platform dispatch.                                   |
| [`darwin-process-inspection.ts`](darwin-process-inspection.ts) | macOS `ps`-based daemon detection.                                                       |
| [`dependency-layer.ts`](dependency-layer.ts)                   | Read-only dependency seed (`GRADLE_RO_DEP_CACHE`) for workers.                           |
| [`overlay.ts`](overlay.ts)                                     | OverlayFS eligibility and capture rules.                                                 |

## Build reports

| File                                                                 | Purpose                                                                          |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| [`build-result-capture-scripts.ts`](build-result-capture-scripts.ts) | Generates the init script and service plugin (Groovy) with safely encoded paths. |
| [`build-results.ts`](build-results.ts)                               | Installs and removes them, loads capture JSON, renders the summary.              |

## Invariants

- **No daemon may hold the cache root during restore or capture.** Prepare fails if a
  daemon of this user is detected or detection is uncertain; post stops every
  registered installation and re-inspects. Uncertainty always denies.
- **Registration is the inventory.** The init script registers each real build's
  installation before any filtering; the sticky `registrations.failed.json` denies
  quiescence for the rest of the invocation.
- **Never signal discovered PIDs.** Only owned stop-client trees are terminated.
- **Generated Groovy never interpolates paths.** Paths are validated and emitted as
  single-quoted literals (`toGroovySingleQuotedString`).
