---
title: Threat Model
weight: 90
description: Threat model for Buildish Mammoth Cache for Gradle and Maven.
---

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

# Threat Model - Buildish Mammoth Cache

## 1. Header

**Project:** Buildish Mammoth Cache for Gradle and Maven.

**Version binding:** This draft is versioned alongside the source and included in each release. A report should be assessed against the model in the affected source revision, not against a later revision. _(documented)_

**Date:** 2026-06-05.

**Author:** The Buildish Authors. _(documented)_

**Reporting cross-reference:** Suspected violations of §8 should be reported through `SECURITY.md` to `security@buildish.org`. This draft informs triage, but the security team makes the final disposition. _(documented)_

**Status:** Draft, awaiting maintainer review as of 2026-06-05. _(inferred)_

**Provenance legend:** _(documented)_ means the claim is present in repository docs, action metadata, tests, or source comments; _(maintainer)_ means confirmed by a maintainer; _(inferred)_ means derived from source behavior or project shape and should be confirmed before publication.

**Draft confidence:** Rough count: 63 documented / 8 maintainer / 38 inferred. The largest inferred areas are operational assumptions, negative side-effect claims, and exact resource-exhaustion thresholds.

Buildish Mammoth Cache is a Node.js GitHub Action that manages Gradle and Maven build-tool cache directories in CI. It restores and saves partitioned base caches, supports distributed worker/aggregator delta exchange across parallel jobs, and for Gradle can validate and provision missing `gradle-wrapper.jar` files before the build runs. _(documented)_

## 2. Scope and Intended Use

Primary intended use cases:

- Running as `buildish-tooling/buildish-mammoth-cache/actions/github/gradle` in GitHub Actions jobs for Gradle builds. _(documented)_
- Running as `buildish-tooling/buildish-mammoth-cache/actions/github/maven` in GitHub Actions jobs for Maven builds. _(documented)_
- Restoring, pruning, observing, saving, and reporting on selected Gradle user home or Maven local repository partitions. _(documented)_
- Exchanging worker cache deltas through GitHub workflow artifacts and merging them in an aggregator job. _(documented)_
- Provisioning Gradle wrapper JARs from canonical Gradle sources, with checksum and detached-signature verification. _(documented)_

Deployment context: a Node 24 GitHub Action running inside a GitHub-hosted or self-hosted Actions runner. Codeberg/Forgejo and GitLab CI support is planned but not part of the current in-scope deployment. _(documented)_

Expected callers and roles:

| Role                                               | Trust level                         | In model?                    | Notes                                                                                                                                        |
| -------------------------------------------------- | ----------------------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Workflow operator                                  | Trusted for the repository/workflow | Yes                          | Chooses action inputs, permissions, `needs`, job topology, and cache partition policy. _(inferred)_                                          |
| Repository contributor on trusted branch           | Trusted by repository policy        | Yes                          | Can influence workspace files, build outputs, wrapper files, and build-tool cache contents. _(inferred)_                                     |
| Pull-request contributor from fork                 | Untrusted                           | Yes                          | May control workspace content and build outputs, but default `read-only` behavior should prevent cache mutation on PR events. _(documented)_ |
| GitHub Actions platform/cache/artifact services    | Trusted service dependency          | Yes                          | Supplies state, cache, artifact, event metadata, and token-scoped APIs. _(inferred)_                                                         |
| Gradle distribution and Gradle GitHub source hosts | Authenticated upstream dependency   | Yes for wrapper provisioning | Wrapper bytes and metadata are expected from canonical HTTPS hosts and verified before installation. _(documented)_                          |
| Maven/Gradle build process invoked by the workflow | Outside this component's control    | Partially                    | Its outputs can become cache inputs; its execution behavior is not provided by this action. _(inferred)_                                     |

Component-family table:

| Family                                 | Representative entry point                                                                         | External touchpoints                                                                           | In model?                                              |
| -------------------------------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| GitHub Gradle action main/post         | `actions/github/gradle/action.yml`, `src/ci/github/gradle/main.ts`, `src/ci/github/gradle/post.ts` | GitHub inputs/state/outputs/logs/summaries, workspace, cache API, artifact API, network, `gpg` | Yes                                                    |
| GitHub Maven action main/post          | `actions/github/maven/action.yml`, `src/ci/github/maven/main.ts`, `src/ci/github/maven/post.ts`    | GitHub inputs/state/outputs/logs/summaries, workspace, cache API, artifact API                 | Yes                                                    |
| Shared cache model and base cache      | `src/cache/model.ts`, `src/cache/streaming/`                                                       | Filesystem, GitHub cache backend                                                               | Yes                                                    |
| Distributed delta protocol             | `src/cache/streaming/worker/worker-service.ts`, `src/cache/streaming/worker/worker-merge.ts`       | Filesystem, temporary directories, GitHub artifact backend                                     | Yes                                                    |
| Gradle wrapper validation/provisioning | `src/build-tool/gradle/wrapper/*`                                                                  | Workspace, HTTPS fetches, temporary files, GnuPG subprocess                                    | Yes                                                    |
| Maven adapter                          | `src/build-tool/maven/*`                                                                           | Filesystem under Maven local repository                                                        | Yes                                                    |
| GitHub platform adapter                | `src/ci/github/*`                                                                                  | GitHub env vars, event payload, toolkit APIs, auth headers                                     | Yes                                                    |
| Job summary and logs                   | `src/util/html.ts`, phase summary builders                                                         | GitHub job summary, logs                                                                       | Yes                                                    |
| Tests, smoke fixtures, benchmarks      | `test/`, `scripts/smoke-test.mjs`                                                                  | Local developer machine, test fixtures                                                         | No                                                     |
| Release and legal tooling              | `buildish-release-tooling/`, `scripts/release-legal*`, `scripts/rat-check.mjs`                     | Local/release environment                                                                      | No                                                     |
| Documentation/site content             | `docs/`, `site/`                                                                                   | Static documentation build                                                                     | No, except when documenting expected security contract |
| Vendored package tree                  | `node_modules/`                                                                                    | Build/test dependency content                                                                  | No                                                     |

## 3. Out of Scope

The project does not attempt to provide:

- A sandbox for arbitrary Gradle or Maven build logic. If a workflow executes untrusted build scripts with secrets or write permissions, that is outside this action's boundary. _(inferred)_
- A security boundary against a malicious workflow operator or someone who can modify workflow YAML on a trusted branch. _(inferred)_
- Protection when the caller explicitly disables safety controls, for example Gradle wrapper validation or provenance verification modes. _(documented)_
- A cryptographic guarantee that cached Maven or Gradle dependencies are legitimate upstream artifacts. The action transports cache files; dependency provenance remains the build tool's and repository's responsibility. _(inferred)_
- A defense against a compromised GitHub Actions runner, compromised Node runtime, compromised `gpg` binary, compromised GitHub cache/artifact service, or compromised repository secrets. _(inferred)_
- Automatic task-output compatibility decisions across platforms. Distributed reuse permits different OS/architectures with matching cache-family inputs; build tools and projects determine output reuse. _(documented)_
- Support for planned non-GitHub CI providers until provider adapters and docs are implemented. _(documented)_
- Security review of examples, tests, benchmarks, release tooling, generated bundles, or `node_modules` as part of this model. _(inferred)_

Repository code not covered by this model:

| Path                             | Policy                                                                                                                                                                    |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/`                          | Test fixtures and test harnesses are not runtime security surfaces. Findings here are ordinary test-quality issues unless they show an in-scope runtime bug. _(inferred)_ |
| `scripts/`                       | Developer/release scripts are out of this runtime action model. _(inferred)_                                                                                              |
| `buildish-release-tooling/`      | Release-process tooling is out of scope for this document. _(inferred)_                                                                                                   |
| `site/` and most `docs/` content | Static documentation is out of runtime scope except where it defines caller responsibilities. _(inferred)_                                                                |
| `node_modules/`                  | Dependency supply-chain assessment is out of scope for this document. _(inferred)_                                                                                        |
| `dist/` when generated           | Generated action bundle should be reviewed through corresponding `src/` files. _(inferred)_                                                                               |

## 4. Trust Boundaries and Data Flow

The primary boundary is the GitHub Action API surface: action inputs, GitHub environment variables, GitHub event metadata, workspace files, cache backend content, and artifact backend content are treated as external inputs until validated by the action. _(documented)_

Data flow:

1. The GitHub entrypoint reads action inputs and selected runner environment values, optionally overlays a workspace-relative config file, and normalizes the merged configuration. _(documented)_
2. Bootstrap creates a provider-neutral CI context, derives a cache model and constructs tool-specific cache partitions. _(documented)_
3. Gradle bootstrap validates target wrapper property files; when needed it downloads wrapper checksum/signature/JAR data from canonical HTTPS hosts, verifies checksum and signature, and installs the JAR atomically. _(documented)_
4. Prepare restores the base cache via the CI cache backend, optionally prunes managed files, applies dependent worker deltas for aggregators, records a cutoff after its own reads/writes, and stores bounded root-local invocation handoff. _(documented)_
5. The workflow's build steps run outside this action and may add, modify, or delete files inside the managed cache partitions. _(inferred)_
6. Finalize checks its pure ownership guard, freezes metadata observations before SDK/config/report content reads, validates recorded identity, runs frozen timestamp GC for eligible writers, saves a base generation or uploads a worker completion envelope, and publishes logs/summaries. Worker envelopes remain available for retries. _(documented)_

Reachability preconditions per component:

| Component family                 | Finding matters only if reachable through                                                                                                                                  |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shared config normalization      | Action inputs, config-file contents, or GitHub event/env overrides accepted by `read*ActionInputs` and `normalize*ActionConfig`. _(documented)_                            |
| Cache family/model generation    | Validated config plus CI context values. _(documented)_                                                                                                                    |
| Manifest capture                 | Files reachable under active partition include globs and not excluded by partition or hard-exclude rules. _(documented)_                                                   |
| Timestamp cache GC               | Files reachable under active partition include globs, not excluded by partition or hard-exclude rules, and older than the configured timestamp cutoff. _(documented)_      |
| Base cache restore/save          | Paths emitted by `createBaseCachePaths` and action-owned family, lineage, and generation keys from the cache model. _(documented)_                                         |
| Delta package staging/upload     | Managed regular files selected by ctime/mtime crossing the build cutoff or forwarded worker upserts; access-only observations carry paths without payloads. _(documented)_ |
| Delta package download/apply     | Artifact packages selected by configured `dependent-jobs`, current run identity, and artifact name prefix. _(documented)_                                                  |
| Gradle wrapper static validation | Targeted `gradle-wrapper.properties` files under `base-directory`. _(documented)_                                                                                          |
| Gradle wrapper network download  | Canonical `services.gradle.org`, `raw.githubusercontent.com`, and, when token-scoped, GitHub API host requests derived from a validated distribution URL. _(documented)_   |
| GnuPG signature verification     | Wrapper payload/signature bytes and pinned trusted keys passed to the GPG subprocess with stripped environment. _(documented)_                                             |
| Job summaries/logs               | Dynamic strings emitted by bootstrap/prepare/finalize reporting sinks. _(documented)_                                                                                      |

## 5. Assumptions About the Environment

- Runtime is Node.js 24, as declared by the action metadata and package engine range. _(documented)_
- The active CI platform is GitHub Actions with functioning `@actions/core`, `@actions/cache`, and `@actions/artifact` behavior. _(documented)_
- The build supplies any Java runtime/toolchain it needs. Mammoth does not detect Java or use Java versions as a cache-family boundary. _(documented)_
- GnuPG is available for Gradle wrapper provenance verification unless that verification mode is not used. _(documented)_
- `GITHUB_WORKSPACE`, `RUNNER_TEMP`, `GITHUB_*`, `RUNNER_OS`, and `RUNNER_ARCH` are supplied honestly by the runner or overridden by documented action inputs. _(inferred)_
- The runner filesystem enforces normal process permissions, symlink behavior, `O_EXCL`, `rename`, `lstat`, `realpath`, and temporary-directory semantics. _(inferred)_
- Runner filesystem access-time behavior is platform-specific and may be stale, deferred, coalesced, or disabled; timestamp cache GC treats timestamps as best-effort freshness signals, not precise usage proof. _(documented)_
- The action runs as a single Node process per action invocation; separate parallel jobs communicate only through cache/artifact backends, not shared memory. _(inferred)_
- Cache and same-run artifact service access uses GitHub-provided, job-scoped Actions runtime credentials. Declared `GITHUB_TOKEN` permissions separately govern authenticated GitHub API calls and explicit cross-run/repository artifact lookup. _(documented)_

Concurrency assumptions:

- Within one job, prepare/finalize state is paired through GitHub post-action state and a single-run prepare guard. _(documented)_
- Distributed workers may run concurrently, but only aggregators save merged base cache state; workers upload deltas instead of saving the base cache. _(documented)_
- Duplicate dependent delta paths are rejected by default; operators can opt into newest-mtime resolution with `allow-duplicate-dependent-delta-paths=true`. _(documented)_
- No other process is expected to modify the cache roots or Mammoth's own state while a Mammoth step runs. A process that does so runs as the same user in the same job, and could equally write arbitrary cache content beforehand or tamper with the Mammoth process; see §5b. _(maintainer)_

Memory, CPU, and time assumptions:

- Wrapper downloads have retry caps, per-request timeouts, and response-size caps. _(documented)_
- Manifest capture is proportional to the number and size of files in managed cache partitions; timestamp GC uses metadata-only scanning proportional to file count. There is no documented global maximum cache size or file count. _(inferred)_
- Delta package processing is proportional to downloaded artifact contents after schema/path/hash validation; exact global size and count limits are delegated to the artifact backend and filesystem capacity. _(inferred)_

What the project does not do to its host:

| Side effect                              | Claim                                                                                                                               |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Opens listening sockets                  | No listening sockets are created. _(inferred)_                                                                                      |
| Makes network requests                   | Yes, for Gradle wrapper metadata/JAR downloads and GitHub toolkit cache/artifact/API operations. _(documented)_                     |
| Spawns child processes                   | Yes, GnuPG verification. _(documented)_                                                                                             |
| Reads environment variables              | Yes, selected GitHub, runner, Maven, Gradle, token, and GPG-related variables. _(documented)_                                       |
| Writes to workspace                      | Yes, Gradle wrapper JAR and metadata files may be written next to targeted wrapper properties files. _(documented)_                 |
| Writes to build-tool cache roots         | Yes, cache restore, timestamp GC, prune-managed cleanup, delta apply, and build hooks may alter managed cache roots. _(documented)_ |
| Writes to temporary directories          | Yes, manifests, delta packages, downloads, and GPG homes use temporary locations. _(documented)_                                    |
| Writes to logs/summaries/outputs/state   | Yes, through GitHub Actions runtime APIs. _(documented)_                                                                            |
| Installs signal handlers                 | None identified in source. _(inferred)_                                                                                             |
| Mutates process-wide locale or FPU state | None identified in source. _(inferred)_                                                                                             |
| Sends tokens to arbitrary hosts          | Auth headers are scoped by exact HTTPS hostname. _(documented)_                                                                     |

## 5a. Build-Time and Configuration Variants

| Knob                                         | Default                                          | Security-relevant effect                                                                                                                                                                                                                                   | Maintainer stance                                                                          |
| -------------------------------------------- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `read-only`                                  | `true` on pull-request events, otherwise `false` | Prevents base cache save and worker delta upload; aggregators perform no artifact exchange when true.                                                                                                                                                      | Production-supported default. _(documented)_                                               |
| `cache-enabled`                              | `true`                                           | When false, cache restore/save/delta behavior is disabled; wrapper provisioning may still run for Gradle.                                                                                                                                                  | Supported. _(documented)_                                                                  |
| `job-mode`                                   | `standalone`                                     | Controls base-cache writers and delta behavior. `distributed-worker` skips base cache save; `distributed-aggregator` consumes deltas and saves merged state.                                                                                               | Supported. _(documented)_                                                                  |
| `allow-duplicate-dependent-delta-paths`      | `false`                                          | When true, conflicting dependent deltas can resolve by modification time instead of failing.                                                                                                                                                               | Supported but should be used only when expected and acceptable. _(documented)_             |
| Cache family generation                      | Action-owned                                     | Always separates build tool and schema; each partition restores only entries with its own compatibility key. Java versions, OS and architecture share by default. The namespace prefix permits explicit isolation.                                         | Production-supported invariant. _(documented)_                                             |
| `cache-partitions`                           | Tool defaults                                    | Changes which cache files are managed; hard safety excludes remain enforced.                                                                                                                                                                               | Supported. _(documented)_                                                                  |
| `cache-gc-mode` / `cache-gc-older-than-days` | `timestamp` / `14`                               | Deletes eligible managed files in writable post, including worker packaging, when mtime is older than grace and current activity does not protect the path. No historical inactivity grace is maintained; filesystem/clock misses may cause recomputation. | Supported default; operators can disable with `off` or increase the cutoff. _(documented)_ |
| `cleanup-enabled`                            | `true`                                           | Gates restore cleanup and timestamp garbage collection.                                                                                                                                                                                                    | Supported global cleanup switch. _(documented)_                                            |
| `restore-cleanup-mode`                       | `none`                                           | `prune-managed` deletes active managed paths after a hit and re-restores them for either build tool.                                                                                                                                                       | Supported opt-in cleanup. _(documented)_                                                   |
| `github-token` / `GITHUB_TOKEN`              | unset input, env fallback                        | Enables authenticated GitHub-host requests and artifact lookup. Token is not persisted in summaries/state by design.                                                                                                                                       | Supported. _(documented)_                                                                  |
| `BUILDISH_MAMMOTH_CACHE_GRADLE_GPG_COMMAND`  | unset                                            | Windows-only absolute GPG override; validated before spawn. Ignored on non-Windows.                                                                                                                                                                        | Supported escape hatch. _(documented)_                                                     |
| `maven-user-home`                            | `$MAVEN_USER_HOME` or `~/.m2`                    | Can target an absolute Maven user-home path outside the workspace, including its repository and wrapper distribution state.                                                                                                                                | Supported; operators must isolate custom roots across trust zones. _(documented)_          |
| `gradle-user-home`                           | Tool default                                     | Non-default values are rejected by the current version.                                                                                                                                                                                                    | Supported default only. _(documented)_                                                     |

## 5b. Filesystem Trust Zones and Validation Cost

Each filesystem check must address an in-scope adversary (§7) or a concrete correctness failure
in the zone where it runs. Checks that only defend against a concurrent same-user process add I/O
without adding a security boundary, because such a process is out of scope (§3, §7). Validate
evidence once per stable phase and pass it on, rather than repeating the same check in every
helper or for every operation. _(maintainer)_

| Zone                  | Contents                                                                                                         | What can go wrong                                                                                                                                              | Required checks                                                                                                                                                                                                     | Not required                                                                                                                           |
| --------------------- | ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Untrusted input       | Restored base-cache objects and downloaded worker artifacts, until admitted                                      | A malicious producer or worker (§7) supplies traversal paths, links, special files, oversized or tampered entries.                                             | Schema, path, entry type (no symbolic links, hard links or special files), size bounds and digests, once per entry when the archive is read or extracted.                                                           | Validating the same entry again in later phases.                                                                                       |
| Live cache roots      | The Gradle user home or Maven local repository partitions the build uses                                         | Correctness: a background process left running by the build changes files during capture; a root or partition directory is a symbolic link or not a directory. | Root and partition-root type and link checks once per phase; no-follow traversal with the entry type checks of that traversal; one consistency check where content is hashed or copied (identity before and after). | Re-walking every ancestor for each operation; repeated identity checks on the same path without an intervening untrusted write.        |
| Mammoth-owned staging | `.mammoth/<invocation>/` paths created by the current invocation: staging, snapshots, downloads, install scratch | Nothing in scope: only the current Mammoth process writes there.                                                                                               | Root binding once per phase. The invocation's in-memory index is authoritative for paths it created.                                                                                                                | Ancestor walks, identity checks before and after reads or writes, link-count and device checks on paths the invocation created itself. |

Interrupted invocations must fail safe, not be recovered. GitHub-hosted runners discard their
filesystem with the job. Within a job, the post step must detect a missing or incomplete main-step
handoff and skip, without repairing state. On persistent roots, such as self-hosted runners, an
invocation must not install or publish from state left by an earlier invocation; it rejects or
discards that state and proceeds cold where needed. Durable intent journals, per-operation recovery
records and `fsync` are not required. _(maintainer)_

## 6. Assumptions About Inputs

Inputs accepted by the project:

- GitHub action inputs declared in `actions/github/gradle/action.yml` and `actions/github/maven/action.yml`. _(documented)_
- Optional workspace-relative YAML/JSON config files, except secrets such as `github-token` are rejected in config files. _(documented)_
- GitHub Actions environment variables and event payload metadata. _(documented)_
- Workspace files including wrapper properties, build-tool cache files, and build reports. _(documented)_
- GitHub base cache entries and workflow artifact packages. _(documented)_
- Network responses for Gradle wrapper checksum, signature, and JAR resources. _(documented)_
- Output of GnuPG invocations. _(documented)_

Per-parameter trust table:

| Entry point         | Parameter/input                                                                    | Attacker-controllable?                                                                        | Caller must enforce                                                                                                                                          |
| ------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Gradle/Maven action | `config-file`                                                                      | Yes, by workflow operator; possibly by repository contributor if workflow points at repo file | Only reference config files from trusted branches when write permissions or secrets are available. _(inferred)_                                              |
| Gradle/Maven action | `base-directory`                                                                   | Yes, by workflow operator                                                                     | Keep it repository-relative and pointed at intended project root. _(documented)_                                                                             |
| Gradle/Maven action | `cache-enabled`                                                                    | Yes, by workflow operator                                                                     | Set intentionally; disabling removes cache behavior but not all Gradle provisioning behavior. _(inferred)_                                                   |
| Gradle/Maven action | `read-only`                                                                        | Yes, by workflow operator                                                                     | Do not override to `false` for untrusted pull-request code unless the cache poisoning risk is accepted. _(documented)_                                       |
| Gradle/Maven action | `job-mode`                                                                         | Yes, by workflow operator                                                                     | Match job topology; use workers for parallel producers and aggregator for the single writer. _(documented)_                                                  |
| Gradle/Maven action | `dependent-jobs`                                                                   | Yes, by workflow operator                                                                     | Include only expected worker jobs and declare `needs` for them. _(documented)_                                                                               |
| Gradle/Maven action | `allow-duplicate-dependent-delta-paths`                                            | Yes, by workflow operator                                                                     | Leave `false` unless last-writer/newest-mtime behavior is acceptable. _(documented)_                                                                         |
| Gradle/Maven action | `cache-key-prefix`                                                                 | Yes, by workflow operator                                                                     | Choose prefixes that avoid unintended cross-project or cross-context reuse. _(inferred)_                                                                     |
| Gradle/Maven action | `cache-partitions`                                                                 | Yes, by workflow operator/config file                                                         | Do not include paths containing secrets or machine-local volatile state; hard excludes are not a full secret scanner. _(inferred)_                           |
| Gradle/Maven action | `cache-gc-mode`, `cache-gc-older-than-days`                                        | Yes, by workflow operator/config file                                                         | Leave timestamp GC enabled for bounded cache growth; disable or increase cutoff only when old, rarely touched cache entries must be retained. _(documented)_ |
| Gradle/Maven action | `cleanup-enabled`, `restore-cleanup-mode`                                          | Yes, by workflow operator/config file                                                         | Enable destructive cleanup only for managed roots whose contents can be recreated. _(documented)_                                                            |
| Gradle action       | `wrapper-properties-files`, `wrapper-properties-glob`, `process-all-wrapper-files` | Yes, by workflow operator/config file                                                         | Target only intended wrapper property files. _(documented)_                                                                                                  |
| Gradle action       | `github-token`                                                                     | Trusted secret, provided by workflow/operator                                                 | Scope token minimally and do not pass secrets to untrusted workflows. _(inferred)_                                                                           |
| Maven action        | `maven-user-home`                                                                  | Yes, by workflow operator                                                                     | Avoid targeting directories that contain secrets or unrelated state; pass the `.m2`-equivalent root rather than its `repository/` child. _(documented)_      |
| GitHub context      | `github-event-name`, `github-ref-name`, `github-default-branch`, `github-job-name` | Yes, by workflow operator                                                                     | In reusable workflows, pass caller context accurately; incorrect values can change read-only defaults, cache keys, and artifact identity. _(documented)_     |
| Repository config   | `read-only` and other allowed config-file keys                                     | Yes, by repository contributors and pull-request authors                                      | Config may make read-only policy stricter but cannot lower the pull-request floor; write-enabling overrides must be direct workflow inputs. _(documented)_   |
| GitHub env          | `GITHUB_TOKEN`                                                                     | Trusted runner secret                                                                         | Grant least privilege through workflow `permissions`. _(inferred)_                                                                                           |
| Workspace           | `gradle-wrapper.properties`                                                        | Yes for repository contributors                                                               | Treat changes to wrapper properties as code changes; run with strict validation. _(documented)_                                                              |
| Build cache root    | Managed cache files                                                                | Yes, via build steps and restored cache/artifacts                                             | Do not store secrets in managed partitions. _(documented)_                                                                                                   |
| Artifact backend    | Delta artifact metadata/payload                                                    | Potentially attacker-controlled by jobs able to publish artifacts in the same run             | Restrict writable job topology and configure `dependent-jobs` accurately. _(inferred)_                                                                       |
| Network             | Wrapper checksum/signature/JAR bodies                                              | Untrusted until validated                                                                     | Rely on HTTPS, checksum, and signature verification; do not disable them for untrusted code. _(documented)_                                                  |

Size, shape, and rate assumptions:

- Cache namespace prefixes and complete action-owned cache keys are length- and character-restricted. _(documented)_
- Cache partition IDs, globs, artifact names, SHA-256 values, worker controls and local metadata are schema-validated. _(documented)_
- Wrapper checksum and signature responses are capped at 64 KiB each; wrapper JAR responses are capped at 10 MiB; wrapper requests default to 3 attempts and 30 seconds per attempt. _(documented)_
- The streaming lifecycle bounds managed directory breadth, depth and active name/decoded-record
  memory. The worker reader validates bounded control records, individually representable payload
  lengths and stream completion. Total host space, backend quota and process memory beyond the
  accounted budgets depend on deployment. See [resource accounting](../dev/cache-protocol/#resource-accounting). _(documented)_

### Artifact-transform workspace contents

The default Gradle `transforms-metadata` partition transports recognized complete
artifact-transform workspaces through base caches and same-run worker artifacts.
This includes derived outputs of transforms that have not opted into Gradle's build
cache. Workspaces contain output files and execution metadata; this feature does not
serialize the configuration cache's configured task graph or include its encryption
key. Configuration-cache entries live in the project directory, outside the Gradle user
home, and the key exclusion remains enforced. _(documented)_

Transform outputs can contain private dependency contents or sensitive values written
by build/plugin logic. Neither `@CacheableTransform` nor its absence establishes that
those files are safe for a particular reader. Operators must authorize all base-cache
and worker-artifact readers for the captured data, considering their CI backend's
actual cache/artifact visibility; a read-only consumer can still read restored content.
Disable the partition when its contents are inappropriate to share. There is no
secret-free-content guarantee, secret scanner or additional confidentiality boundary
provided by workspace selection. _(documented)_

Workspace membership and deterministic whole-producer selection protect complete-unit
consistency within the existing trusted-producer model. Ordinary aggregate Gradle
base restore trusts the exact selected Mammoth-published object's partition projection
and SDK extraction. Publication enforces ownership, exclusions and workspace
completeness. Restore checks the envelope, staged roots and the native paths at
move and merge boundaries. The filesystem and the tools writing the files determine
filename portability within intact subtrees. Other base paths retain full structural
discovery. Base restore does not hash payload bytes, including snapshot
initialization. Same-size base payload corruption is not detected. Authorized
producers and the cache service are trusted for these bytes.
Incoming worker archives validate each payload SHA-256, including losing bodies,
and require full stream and unit acceptance before live installation. Native
base observation uses metadata and can miss a byte change that preserves the
compared metadata. Scoped identity checks guard the native moves. The owning
operation waits for SDK settlement before returning independent sources. These
checks preserve the existing trusted-producer boundary. _(documented)_

## 7. Adversary Model

In-scope adversaries:

| Actor                                                    | Capabilities                                                                                                                                               | Goals                                                                                                                                                   |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Untrusted pull-request author                            | Can change repository files and build outputs for PR workflows; may influence wrapper properties, config files, and cache content observed during the run. | Poison shared caches, exfiltrate secrets through logs/summaries/cache/artifacts, cause action failure, or install malicious wrapper bytes. _(inferred)_ |
| Malicious or compromised worker job in same workflow run | Can upload malformed or conflicting delta artifacts if it has artifact write permission and is referenced by the aggregator.                               | Poison merged cache, overwrite files outside the cache root, exhaust resources, or hide conflict. _(inferred)_                                          |
| Network attacker or compromised wrapper content endpoint | Can return malicious, oversized, slow, or inconsistent wrapper metadata/JAR responses.                                                                     | Install malicious wrapper JAR or deny service. _(inferred)_                                                                                             |
| Malicious cache entry producer                           | Can cause future restores to include unexpected cache files if a trusted workflow saved them under a reusable key.                                         | Poison dependencies, cause build nondeterminism, or leak cached secret-bearing files. _(inferred)_                                                      |
| Static analyzer, fuzzer, or human reporter               | Can report potential vulnerabilities.                                                                                                                      | Needs deterministic triage routing against this model. _(inferred)_                                                                                     |

Out-of-scope adversaries:

- An attacker who controls the trusted branch workflow YAML or action inputs has already crossed the repository's CI trust boundary. _(inferred)_
- An attacker who controls the runner host, Node runtime, filesystem semantics, GPG binary, GitHub toolkit implementation, or GitHub cache/artifact service is outside this component's enforceable boundary. _(inferred)_
- An attacker who can read repository secrets through another workflow step is outside this action's boundary. _(inferred)_
- A process in the same job or running as the same OS user that modifies cache roots or Mammoth-owned state while Mammoth runs. It can already write arbitrary cache content or tamper with the Mammoth process, so races between a check and a use are not a security boundary (§5b). _(maintainer)_
- An attacker who requires maintainers to run non-default or discouraged configurations is handled as non-default-build or property-disclaimed triage, depending on maintainer stance. _(inferred)_

## 8. Security Properties the Project Provides

| Property                                                                                                                                                                                                                  | Conditions                                                                                                         | Violation symptom                                                                            | Severity tier                                                                                  | Provenance     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | -------------- |
| Workspace-relative config files cannot escape the workspace through direct `..` traversal or symlink resolution.                                                                                                          | `config-file` is used through the normal Gradle/Maven config resolution path.                                      | Reads a config file outside the workspace.                                                   | Security-critical if attacker-controlled config path can read sensitive files.                 | _(documented)_ |
| Repository config cannot lower the event-derived pull-request read-only floor.                                                                                                                                            | Normal config-file overlay and normalization are used.                                                             | A checked-out `read-only: false` value enables cache or artifact writes on a PR.             | Security-critical in a privileged workflow that exposes write-capable credentials.             | _(documented)_ |
| Read-only distributed execution performs no artifact exchange or aggregation.                                                                                                                                             | Effective read-only mode is true.                                                                                  | A worker uploads, or an aggregator contacts the artifact backend or mutates merged state.    | Security-relevant write-policy violation.                                                      | _(documented)_ |
| User-supplied repository-relative paths for base directory and Gradle wrapper selection reject absolute/rooted/drive/UNC traversal forms.                                                                                 | Normal action input normalization is used.                                                                         | Action reads or writes outside intended workspace through those inputs.                      | Security-critical for untrusted PR/workspace contexts.                                         | _(documented)_ |
| Gradle wrapper properties must be regular files inside the workspace and not symlinks.                                                                                                                                    | Gradle wrapper validation is enabled and target files are discovered normally.                                     | Symlink traversal or non-file wrapper target is accepted.                                    | Security-critical.                                                                             | _(documented)_ |
| Gradle wrapper distribution URLs are pinned to canonical HTTPS `services.gradle.org` distribution URLs without credentials, port, query, or fragment.                                                                     | Gradle wrapper validation is not disabled.                                                                         | Wrapper plan derives from an attacker-controlled host or URL shape.                          | Security-critical.                                                                             | _(documented)_ |
| Missing Gradle wrapper JARs are installed only after SHA-256 and pinned detached-signature verification.                                                                                                                  | Normal wrapper provisioning path, GPG available, and Gradle trusted key allowlist current.                         | Malicious wrapper JAR is installed or accepted.                                              | Security-critical.                                                                             | _(documented)_ |
| Wrapper network requests are bounded by timeout, retry, and response-size caps.                                                                                                                                           | Wrapper provisioning uses default or validated request settings.                                                   | Unbounded hang or memory exhaustion from wrapper endpoints.                                  | Security-critical for availability if attacker can influence endpoints; otherwise reliability. | _(documented)_ |
| GitHub auth headers are scoped by exact HTTPS host and token values are not written to summaries/state/logs.                                                                                                              | GitHub platform adapter creates headers from `github-token` or `GITHUB_TOKEN`.                                     | Token sent to unrelated host or logged.                                                      | Security-critical.                                                                             | _(documented)_ |
| GPG child processes receive a minimal environment excluding CI tokens and application secrets.                                                                                                                            | Signature verification uses `buildMinimalChildEnv`.                                                                | Token-bearing parent environment inherited by GPG.                                           | Security-critical for confidentiality.                                                         | _(documented)_ |
| Cache families always include action-owned build tool, schema, and partition dimensions.                                                                                                                                  | Normal cache-model rendering is used.                                                                              | Cache lineage collision across structurally incompatible states.                             | Security-critical if it enables cache poisoning across trust contexts; otherwise correctness.  | _(documented)_ |
| Pull-request events default to read-only cache behavior.                                                                                                                                                                  | Event name resolves to `pull_request` or `pull_request_target` and caller does not override `read-only`.           | Untrusted PR saves base cache or uploads worker delta by default.                            | Security-critical for cache integrity.                                                         | _(documented)_ |
| Distributed workers do not save shared base caches.                                                                                                                                                                       | `job-mode=distributed-worker`.                                                                                     | Multiple parallel workers write conflicting base cache state.                                | Correctness/availability; security-critical if it enables poisoned shared cache.               | _(documented)_ |
| Dependent delta envelopes must match repository, workflow/run, producer attempt, source revision when available, ref, cache family/lineage, build tool, partition layout. Producer runner OS/architecture are diagnostic. | Aggregator downloads worker deltas through normal path.                                                            | Cross-context or incompatible delta is applied.                                              | Security-critical for cache integrity.                                                         | _(documented)_ |
| Delta discovery, selected artifact size, expanded package size, and manifest cardinality are bounded before cache mutation.                                                                                               | Aggregator uses strict package4/manifest3 discovery and download.                                                  | Same-run artifact writers cause unbounded metadata/package processing.                       | Availability boundary; it does not make trusted worker output safe.                            | _(documented)_ |
| Delta artifact metadata and manifests are schema-validated and sorted; relative upserts carry lowercase SHA-256 hashes and used paths carry no payload.                                                                   | Delta package download path uses `downloadCutoffPackage`.                                                          | Malformed package is accepted.                                                               | Security-critical.                                                                             | _(documented)_ |
| Delta payload file hashes are verified before apply.                                                                                                                                                                      | Downloaded delta packages include payload files and metadata.                                                      | Tampered payload is applied.                                                                 | Security-critical.                                                                             | _(documented)_ |
| Delta payload paths and cache-relative paths cannot escape package/root directories.                                                                                                                                      | Streaming path schemas and guarded native root operations apply before staging and installation.                   | Path traversal writes, deletes, or reads outside package/cache root.                         | Security-critical.                                                                             | _(documented)_ |
| Symlinks are rejected during delta package walks and before cache file read/write in the delta pipeline.                                                                                                                  | Worker framing and native cache paths apply no-follow and shape checks.                                            | Symlink target outside cache root is read or overwritten.                                    | Security-critical.                                                                             | _(documented)_ |
| Writes of wrapper JARs, GPG temp files, guard files, and delta payloads are atomic or use exclusive creation where documented.                                                                                            | Underlying filesystem honors `wx`/rename semantics.                                                                | Partial writes or race-overwrite are observable.                                             | Security-critical for integrity where attacker can race; otherwise reliability.                | _(documented)_ |
| Job-summary HTML fragments (links) are built from escaped values, enforced by the `SafeHtml` type at compile time, and Markdown summary values are escaped by helpers.                                                    | Callers use `escapeHtml`, `createHtmlLink`, `escapeSummaryText`, or explicit `safeHtml` only for trusted literals. | Branch names, job names, paths, or URLs inject HTML/Markdown into summary.                   | Security-critical if it can spoof links or expose secrets; otherwise UI integrity.             | _(documented)_ |
| Hard cache excludes omit known unsafe Gradle and Maven state such as lock files and selected secret/volatile metadata.                                                                                                    | Default hard excludes remain enforced.                                                                             | Restored cache contains known lock/secret/volatile classes that should never be transported. | Security-critical for secret-bearing files; otherwise correctness/availability.                | _(documented)_ |

Local-v2 state binds the owner, model and policy and remains outside cache
payloads. Post verifies the successful main handoff. Interrupted owners and
known legacy intents reject admission, preserving retained paths. Package
checksums establish transfer integrity within the existing producer trust
model. GC uses current activity and can miss access on filesystems with
limited atime. _(documented)_

## 9. Security Properties the Project Does Not Provide

- No sandboxing of Gradle, Maven, shell, test, plugin, or build-script execution. The action manages cache state around the build; it does not constrain the build. _(inferred)_
- No guarantee that the contents of a restored dependency cache are semantically safe, up to date, license-compliant, or free of malicious artifacts. _(inferred)_
- No end-to-end cryptographic authenticity for Maven/Gradle dependency artifacts beyond what Maven/Gradle/repository configuration already provides. _(inferred)_
- No protection if operators grant write tokens/secrets to untrusted workflows or override `read-only=false` for untrusted PRs. _(inferred)_
- No guarantee that built-in or custom cache partitions are secret-free. Hard excludes cover known built-in unsafe paths, not all possible project-specific secrets. _(documented)_
- No constant-time, cryptographic, authentication, authorization, or access-control guarantees for its own APIs; it relies on GitHub Actions permissions and repository policy. _(inferred)_
- No promise that concurrent writers make newest-prefix restore globally deterministic; current-ref and default-branch candidates remain compatibility-bounded. _(documented)_
- No global resource-exhaustion guarantee for arbitrarily large cache roots or manifest capture.
  Traversal and hashing concurrency are bounded, but the documented delta-exchange caps cover
  artifact discovery and package validation rather than local cache-root cardinality. _(inferred)_
- No protection against malicious or compromised GitHub cache/artifact services, runner hosts, `gpg`, Node.js, npm dependencies, or GitHub toolkit packages. _(inferred)_
- No support guarantee for non-GitHub CI execution paths in the current model. _(documented)_

False-friend properties:

- SHA-256 hashes in manifests and delta packages provide tamper detection for package payloads; they are not an authorization mechanism and do not prove that a worker job was trustworthy. _(inferred)_
- Envelope identity checks limit accidental or same-run cross-context substitution; any job with
  artifact-write authority in the same trusted workflow run may still attempt to impersonate a
  configured worker, so workflow permissions and topology remain the authorization boundary. _(inferred)_
- Cache-family partition fingerprints prevent accidental cache-layout collisions; they do not prove that cache contents are safe or produced by trusted code. _(inferred)_
- `read-only` prevents this action from saving cache/delta state; it does not make the rest of the workflow read-only. _(inferred)_
- Gradle wrapper verification authenticates the wrapper JAR provisioning path; it does not authenticate all Gradle distributions, plugins, dependencies, or build scripts. _(documented)_
- Job summaries are escaped for display; they are not an audit log or tamper-proof record. _(inferred)_

Well-known attack classes left to the caller:

- Cache poisoning through overly broad workflow permissions or namespace sharing must be controlled by workflow topology and branch/PR policy. _(inferred)_
- Dependency confusion, malicious transitive dependencies, and compromised package repositories must be handled by Maven/Gradle dependency management and repository policy. _(inferred)_
- Secret exfiltration by malicious build scripts must be prevented by workflow permission/secrets design, not by this cache action. _(inferred)_
- Build cache poisoning at the build-tool semantic layer must be controlled through trusted build inputs and build-tool configuration. _(inferred)_

## 10. Downstream Responsibilities

Operators and workflow authors must:

- Pin the action reference to a reviewed commit or release appropriate for their repository policy. _(inferred)_
- Use least-privilege GitHub `permissions`; ordinary cache and same-run artifact operations do not require `actions: write`. Grant `actions` access only at an explicit GitHub API or cross-execution boundary that documents the need. _(documented)_
- Do not expose write-capable cache operation to untrusted pull-request code; preserve default PR read-only behavior unless the risk is explicitly accepted. _(documented)_
- Ensure reusable workflows pass the original caller's event name, ref name, and default branch when needed, so read-only behavior and cache lineages reflect the caller. _(documented)_
- Keep distributed worker job names unique and configure aggregator `needs` to include every worker. _(documented)_
- Keep distributed workers and aggregators on identical cache-family/partition inputs. Declare platform-sensitive task inputs, distinguish Maven artifact coordinates, or opt into platform isolation with `cache-key-prefix`. _(documented)_
- Treat `cache-partitions` as a data classification decision; do not include directories that may contain secrets or host-local state. _(inferred)_
- Leave Gradle wrapper validation/provenance in strict/verify mode for production use unless maintainers document an approved exception. _(inferred)_
- Review changes to `gradle-wrapper.properties`, cache config files, and workflow YAML as security-relevant. _(inferred)_
- Supply Java for build execution as needed, and GnuPG for Gradle wrapper provenance verification. _(documented)_
- Avoid sharing cache namespaces across repositories or trust zones on backends without repository isolation. Action-owned family dimensions and partition compatibility keys prevent sharing across incompatible build tools and partition layouts; Java/OS/architecture sharing is intentional. _(inferred)_
- For self-hosted runners, ensure temporary directories, Maven local repository paths, Gradle user homes, and workspace cleanup policies do not retain sensitive state across trust boundaries. _(inferred)_

## 11. Known Misuse Patterns

- Setting `read-only=false` on pull-request workflows from forks, allowing untrusted code to write cache or delta state. _(inferred)_
- Choosing a `cache-key-prefix` that intentionally overlaps unrelated trust domains on a backend without repository-level isolation. _(inferred)_
- Adding custom cache partitions that include secret-bearing build output, credentials, local keystores, or machine-specific state. _(inferred)_
- Enabling `allow-duplicate-dependent-delta-paths=true` to mask real worker conflicts instead of excluding volatile files or fixing partition boundaries. _(documented)_
- Running a distributed aggregator without `needs` on all worker jobs, causing incomplete or stale delta consumption. _(documented)_
- Reusing worker job names in a workflow run, causing artifact identity collisions. _(documented)_
- Disabling Gradle wrapper validation/provenance in workflows that build untrusted repository content. _(inferred)_
- Assuming wrapper JAR verification covers dependency/plugin provenance. _(documented)_
- Pointing Maven local repository at a shared self-hosted-runner location that also serves jobs from less trusted repositories. _(inferred)_

## 11a. Known Non-Findings

| Reported pattern                                                                                                  | Why it is not a bug under this model                                                                                       | Suppression guidance                                                                                                                |
| ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `github-token` or `GITHUB_TOKEN` is read from inputs/env.                                                         | Token use is intentional; headers are scoped to exact HTTPS GitHub API host and diagnostics log presence only. See §8.     | Suppress if no token value is logged or sent to a non-matching host. _(documented)_                                                 |
| `safeHtml()` exists and can mark strings safe.                                                                    | It is an explicit opt-in for trusted literals/pre-sanitized fragments; normal dynamic content should use escaping helpers. | Flag only call sites passing attacker-controlled raw values. _(documented)_                                                         |
| `gpg` is spawned.                                                                                                 | GPG is required for detached-signature verification; environment is stripped and Windows override is validated.            | Suppress generic spawn findings unless command path validation or env stripping is bypassed. _(documented)_                         |
| Cache save is skipped for `distributed-worker`.                                                                   | This is intentional writer coordination, not a broken save path.                                                           | Suppress reports claiming workers should save base cache. _(documented)_                                                            |
| Default-branch and pull-request base-branch generations can warm a cold current-ref lineage.                      | The fallback is explicit and remains inside the same action-owned compatibility family.                                    | Treat as by design unless backend scoping lets the lineage cross an unrepresented trust boundary. _(documented)_                    |
| Hard excludes cannot be removed by custom partitions.                                                             | Hard excludes are deliberate safety policy for known volatile/secret/lock files.                                           | Suppress reports treating this as lack of configurability. _(documented)_                                                           |
| Delta manifests use normalized relative paths instead of absolute paths.                                          | This prevents worker absolute paths from leaving the worker and is required for portability.                               | Suppress reports expecting absolute path preservation in artifacts. _(documented)_                                                  |
| A check-then-use gap (for example `lstat` then `open` or `rename`) in a live cache root or Mammoth-owned staging. | Exploiting it needs a concurrent same-user process, which is out of scope (§7); see §5b.                                   | Flag only if untrusted archive data alone, without a concurrent process, can cause a read or write outside the root. _(maintainer)_ |
| An entry validated at ingestion is not validated again in a later phase.                                          | §5b requires validation once per stable phase; repeating it guards nothing in scope.                                       | Flag only if a later phase reads an entry that the earlier validation did not cover. _(maintainer)_                                 |
| No crash recovery or durable journal for an interrupted invocation.                                               | §5b requires interrupted invocations to fail safe; leftover state is rejected or discarded, not recovered.                 | Flag only if leftover state is installed or published. _(maintainer)_                                                               |
| Non-`src/` findings in tests, docs, release tooling, or `node_modules`.                                           | Those components are out of this runtime model unless they demonstrate a reachable runtime issue.                          | Route to `OUT-OF-MODEL: unsupported-component`. _(inferred)_                                                                        |

## 12. Conditions That Would Change This Model

Revise this model when any of the following occur:

- A non-GitHub CI provider becomes supported. _(documented)_
- A new public action input, environment override, config-file key, or output is added. _(inferred)_
- Default values for `read-only`, wrapper validation/provenance, job modes, cleanup, or duplicate delta handling change. _(inferred)_
- A new build tool adapter or new cache partition family is added. _(inferred)_
- Maven gains wrapper provisioning or other network/subprocess behavior. _(inferred)_
- The distributed delta package schema, artifact selection identity, or merge conflict rules change. _(inferred)_
- The action starts reading or writing new filesystem locations outside current workspace/cache/temp roots. _(inferred)_
- Several Mammoth invocations, or other tools, start sharing a cache root or Mammoth-owned state at the same time; revisit the zones in §5b. _(maintainer)_
- The action begins handling secrets, credentials, private package repositories, or dependency provenance directly. _(inferred)_
- Any vulnerability report cannot be routed to one of the §13 dispositions. That is a `MODEL-GAP` and should revise §8, §9, or the relevant assumptions. _(inferred)_

## 13. Triage Dispositions

| Disposition                            | Meaning                                                                                                                                                                        | Licensed by |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------- |
| `VALID`                                | Violates a property the project claims, via an in-scope adversary and input.                                                                                                   | §6, §7, §8  |
| `VALID-HARDENING`                      | No §8 property is violated, but the API makes a §11 misuse easy enough that the project elects to harden it. Report privately; fix at maintainer discretion; typically no CVE. | §11         |
| `OUT-OF-MODEL: trusted-input`          | Requires attacker control of a parameter the model marks trusted.                                                                                                              | §6          |
| `OUT-OF-MODEL: adversary-not-in-scope` | Requires an attacker capability the model excludes.                                                                                                                            | §7          |
| `OUT-OF-MODEL: unsupported-component`  | Lands only in tests, docs, release tooling, `node_modules`, generated bundles, or other code placed out of runtime scope.                                                      | §3          |
| `OUT-OF-MODEL: non-default-build`      | Only manifests under a non-default or maintainer-discouraged configuration variant.                                                                                            | §5a         |
| `BY-DESIGN: property-disclaimed`       | Concerns a property the project explicitly does not provide.                                                                                                                   | §9          |
| `KNOWN-NON-FINDING`                    | Matches a documented recurring false positive.                                                                                                                                 | §11a        |
| `MODEL-GAP`                            | Cannot be cleanly routed to any listed disposition. Revise this model before final triage.                                                                                     | §12         |

## 14. Open Questions for Maintainers

Wave 1 - publishability and production posture:

| Question                                                                                                                                | Proposed answer                                                                                                       | Lands in   |
| --------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ---------- |
| Should this document live at `docs/threat-model.md`, be linked from user security docs, or be mirrored at repository root?              | Keep `docs/threat-model.md` canonical and link from `docs/user/security.md` and `SECURITY-ASSESSMENT.md`.             | §1         |
| Is `maven-user-home` intentionally allowed to point outside the workspace?                                                              | Yes, because Maven user homes commonly live outside workspaces, but operators must not share them across trust zones. | §5a, §10   |
| Are the rough resource guarantees in §8 intentionally limited to wrapper downloads and delta validation, with no global cache-root cap? | Yes; large cache roots are operator responsibility and backend limits apply.                                          | §5, §8, §9 |

Wave 2 - trust roles and adversaries:

| Question                                                                                                                                                                 | Proposed answer                                                                                                                                                                          | Lands in   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| Is a trusted-branch repository contributor considered trusted for cache contents?                                                                                        | Yes; repository branch protection determines that trust.                                                                                                                                 | §2, §7     |
| Should malicious build scripts in untrusted PRs be explicitly in scope only for cache poisoning/exfiltration through this action, not for arbitrary workflow compromise? | Yes. The action should not be modeled as a build sandbox.                                                                                                                                | §3, §7, §9 |
| Is a compromised GitHub cache/artifact service out of scope?                                                                                                             | Yes. Base restore relies on authorized producers and GitHub service trust and permissions. It retains move-boundary checks. Incoming workers retain strict admission and payload hashes. | §3, §7, §9 |
| Is dependency provenance intentionally left to Maven/Gradle and repository policy?                                                                                       | Yes. This action manages transport/reuse of cache files, not package authenticity.                                                                                                       | §9, §10    |
| Should self-hosted runner persistence across repositories be called out more strongly?                                                                                   | Yes, as an operator responsibility for cache roots and temp/workspace cleanup.                                                                                                           | §5, §10    |

Wave 3 - side effects and non-findings:

| Question                                                                                                                     | Proposed answer                                                                                                  | Lands in    |
| ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ----------- |
| Are the negative side-effect claims complete: no listening sockets, no signal handlers, no process-wide locale/FPU mutation? | Yes for the current source tree.                                                                                 | §5          |
| Should findings in generated `dist/` be triaged through source files rather than directly against bundles?                   | Yes, unless the release bundle differs from source behavior.                                                     | §3, §11a    |
| Should `safeHtml()` be listed as a known non-finding or should every use require local justification?                        | Keep it as known non-finding but require review for attacker-controlled strings.                                 | §11a        |
| Should token-presence diagnostics remain explicitly permitted?                                                               | Yes, as long as values are never logged.                                                                         | §8, §11a    |
| Should cross-runner delta reuse remain categorically unsupported?                                                            | No. Matching families can share across OS/architecture; platform-sensitive outputs are a project responsibility. | §3, §8, §10 |

## 15. Optional Machine-Readable Companion

No machine-readable companion is included in this draft. If automated triage consumes this model, generate `docs/threat-model.yaml` from the prose sections containing:

- Component families and in/out-of-scope status from §2 and §3.
- Entry points and per-parameter trust levels from §6.
- Security-relevant knobs from §5a.
- Claimed properties and violation symptoms from §8.
- Disclaimed properties and false friends from §9.
- Known non-findings from §11a.
- Closed triage dispositions from §13.
