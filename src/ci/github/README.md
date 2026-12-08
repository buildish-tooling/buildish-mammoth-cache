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

# `ci/github/`

GitHub Actions provider. The four bundles in `dist/github/<tool>/{main,post}/` are built
from the entry points in [`gradle/`](gradle/README.md) and [`maven/`](maven/README.md)
(see the `bundle:github:*` scripts in `package.json`).

| File                                   | Purpose                                                                                              |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| [`provider.ts`](provider.ts)           | `CiJobContext` from runner environment and override inputs; API auth headers.                        |
| [`action-inputs.ts`](action-inputs.ts) | Direct-only GitHub inputs (token, context overrides).                                                |
| [`matrix-name.ts`](matrix-name.ts)     | Distinct default job names for matrix cells from `toJSON(matrix)`.                                   |
| [`host.ts`](host.ts)                   | `CompositeHost` over `@actions/core`.                                                                |
| [`report-sink.ts`](report-sink.ts)     | Log groups and step summary output.                                                                  |
| [`cache.ts`](cache.ts)                 | `BaseCacheBackend` over `@actions/cache`, rooted at the cache root.                                  |
| [`artifacts.ts`](artifacts.ts)         | `WorkflowArtifactBackend` over `@actions/artifact`, with raw worker mode.                            |
| [`streaming.ts`](streaming.ts)         | Lazy backend, hook-removal and report factories handed to the phases.                                |
| [`overlay.ts`](overlay.ts)             | OverlayFS driver for the entrypoints: hosted `sudo -n`, warnings, busy-unmount retry time per phase. |
| [`index.ts`](index.ts)                 | Barrel used by tests.                                                                                |

## Notes

- **Lazy SDK loading.** `streaming.ts` imports `cache.ts`, `artifacts.ts` and the Gradle
  report loader on first use, so post paths that skip work never load them.
- **Cache root as archive root.** `cache.ts` runs toolkit calls with `cwd` and
  `GITHUB_WORKSPACE` set to the cache root and relative paths, serialized across
  instances, because the toolkit hashes path arguments into the cache version.
- **Save confirmation.** Base-cache saves need cache service V2
  (`githubCacheFinalizesSave`); otherwise save reports unavailable and restore still
  works. The selector mirrors toolkit internals and must be rechecked on upgrades.
- **Context overrides.** Reusable workflows pass `github-event-name`, `github-ref-name`,
  `github-default-branch` and `github-job-name` because `workflow_call` changes the
  environment GitHub provides. The event payload (`GITHUB_EVENT_PATH`) supplies the
  default branch and, on pull requests, a restore-only base-branch fallback; see
  `provider.ts`.
