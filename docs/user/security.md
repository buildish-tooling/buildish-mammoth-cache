---
title: Security
weight: 50
description: Required permissions, wrapper verification, token scoping, and hard cache exclusions for Buildish Mammoth Cache for Gradle and Maven.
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

## GitHub Actions permissions

Ordinary standalone and same-run distributed workflows need only the permissions required by their
other steps. The examples use `contents: read` for `actions/checkout`; cache restore/save and
same-run delta artifact upload/list/download/delete use GitHub-provided, job-scoped Actions runtime
credentials rather than the workflow's `GITHUB_TOKEN`. Do not grant `actions: write` for those
operations—it is broader than this action needs.

Explicit cross-run or cross-repository artifact lookup is a separate API boundary and is not used by
the current ordinary workflow contract. Such a feature requires a token with access to the target
run/repository and must document its `actions` permission at that point. Likewise, grant additional
permissions only when another workflow step or an authenticated GitHub API request requires them.

Read-only workers upload no envelopes. Read-only aggregators do not contact the artifact backend at
all: their dependent-delta result is `skipped-read-only`. When possible, skip the aggregator job on
pull-request events to avoid allocating a runner that can only perform this no-op.

The `github-token` input (or `GITHUB_TOKEN` environment variable) is used only by the **Gradle**
action for authenticated wrapper JAR downloads against the GitHub API. The Maven action does not
use it. It is never written to job summaries or persisted in post-action state.

## Security

### Gradle wrapper verification {#gradle-wrapper-verification}

Every `gradle-wrapper.jar` provisioned by this action goes through a three-step verification chain
before it is written to disk:

1. **SHA-256 checksum** — the expected digest is downloaded from `services.gradle.org` over HTTPS
   and compared to the downloaded JAR bytes.
2. **Detached OpenPGP signature** — the ASCII-armored `.asc` signature is downloaded from
   `services.gradle.org` and verified against a pinned Gradle signing-key allowlist using a fresh
   ephemeral GnuPG home with automatic key retrieval disabled. Acceptance requires a valid
   signature and matching pinned primary and signing fingerprints. The pinned keys live in
   `src/build-tool/gradle/wrapper/signature.ts`.
3. **Race-condition guard** — the JAR is written atomically via a temporary file so a partially
   written JAR is never exposed to the Gradle invocation.

The key allowlist is designed to support smooth Gradle signing-key rotation: old and new keys may
overlap in the allowlist. Remove a retired key only after it no longer signs any wrapper version
you intend to support.

To override the GnuPG binary (for example, on Windows runners where multiple `gpg` variants may
exist), set the `BUILDISH_MAMMOTH_CACHE_GRADLE_GPG_COMMAND` environment variable before the action
runs.

### JDK signature checks {#jdk-signature-checks}

The example workflows set `verify-signature: true` on `actions/setup-java`, so the job fails if the
GPG signature of a downloaded JDK cannot be verified. Without the input, `actions/setup-java` v6
still checks the signature, but only logs a warning if the check fails.

Before you copy the line, note its limits:

- **Distributions.** Only `temurin` and `microsoft` are supported. If you change `distribution` to
  any other value, remove the line; otherwise the job fails.
- **Fresh downloads only.** JDKs that are already in the runner's tool cache are not checked. This
  includes the JDKs preinstalled on the runner image.
- **GPG.** `gpg` must be on the `PATH`. Check this for self-hosted runners and job containers.
- **Key rotation.** If the vendor legitimately changes its signing key, downloads fail until an
  `actions/setup-java` release includes the new key. Until then, you can pass the new key in
  `verify-signature-public-key`. Confirm the key through the vendor's documentation first.

See [Download integrity and signatures](https://github.com/actions/setup-java/blob/v6/README.md#download-integrity-and-signatures)
in the `actions/setup-java` README for details.

### Token scoping

- `github-token` is used exclusively by the Gradle action for authenticated requests to
  `api.github.com` and `raw.githubusercontent.com` when downloading wrapper JARs. It is applied
  per-host so it is never sent to any other endpoint.
- The token is never written to workflow summaries, log output, or post-action state.

### Threat model

#### Assumed attacker capabilities

The threat model considers two attacker categories:

- **External attacker** — no repository access, no ability to push commits or create pull
  requests. An external attacker cannot interact with the repository's GitHub Actions cache at
  all.
- **Contributor with pull-request access** — can open a pull request and trigger
  `pull_request` / `pull_request_target` workflow runs. This is the primary threat actor for
  cache-poisoning scenarios.

Actors with direct push access to a repository's default branch are considered trusted. The
security posture of CI in general degrades when untrusted actors gain push access, which is
outside the scope of this threat model.

#### Impact of a successful cache poisoning

GitHub Actions cache entries are scoped to a branch and a workflow. A poisoned cache entry
means that malicious files — for example, a trojaned build-tool JAR or a plugin that executes
arbitrary code — can be injected into a future build that restores from that entry. Because
the build tool (Gradle or Maven) loads and executes JARs from its local cache directory,
arbitrary code execution within the build is a realistic impact of a successfully poisoned
entry.

The most dangerous scenario is poisoning the **default branch** (`main` / `master`) cache,
because all PR builds fall back to it via the restore key chain.

#### Mitigations already in place

| Mitigation                                | Detail                                                                                                                                                                                                                                                          |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Read-only by default on PRs**           | `pull_request` and `pull_request_target` events default to `read-only: true`. Worker and aggregator jobs on PRs do not save cache entries or upload delta artifacts to the shared backend, so a PR build cannot mutate the default-branch cache.                |
| **Trusted lowering of the PR floor**      | Repository config can enable read-only mode but cannot disable the pull-request default. Only a direct workflow input can make that trusted-workflow decision.                                                                                                  |
| **Gradle wrapper JAR verification**       | Every wrapper JAR is verified with a SHA-256 checksum and a GnuPG detached signature against a pinned key allowlist before it is written to disk. A tampered JAR downloaded from a compromised `distributionUrl` is rejected before Gradle is invoked.          |
| **Hard cache exclusions**                 | Paths that could carry encryption key material, PID-bearing lock files, or per-runner absolute paths are excluded unconditionally and cannot be re-enabled via `cache-partitions` overrides. See [Hard cache safety exclusions](#hard-cache-safety-exclusions). |
| **Token never persisted**                 | `github-token` is applied per-host and never written to summaries, logs, or post-action state. A token leak via a poisoned cache is therefore not possible through this action.                                                                                 |
| **Delta artifact integrity verification** | Before a distributed aggregator applies any worker delta, it verifies each file's SHA-256 against the metadata in the artifact's `delta-package.json`. A corrupted or tampered artifact is rejected before any file is written to the cache directory.          |

#### Residual risks

- **Cache entries are not verified against their generation digest at restore time.** GitHub's
  cache backend selects entries by key prefix and creation time. A malicious actor with cache-write
  access can publish a newer generation in a compatible lineage, and the action does not rehash the
  restored archive before use. This is a fundamental limitation of the underlying `@actions/cache`
  service.
- **Third-party plugin JARs are not re-verified after the initial build.** Once a plugin JAR is
  cached, subsequent restores trust the cache entry. A poisoned entry that replaces a legitimate
  plugin JAR will execute on the next build without further verification. Mitigate this by
  using lockfiles, dependency verification (Gradle's `--write-verification-metadata`), or
  `read-only: true` on jobs where cache freshness is not required.
- **`main` branch cache affects all subsequent workflows.** A single poisoned save to the
  default-branch cache lineage propagates to every future build on that branch until a clean
  generation becomes the newest entry. Treat cache write access with the same sensitivity as push
  access.

### Gradle configuration cache and isolated projects {#configuration-cache}

Enabling Gradle's configuration cache, or isolated projects, which turns the configuration cache
on, does not change who controls the build code a job runs. It does add files that can hold
secrets:

- Configuration-cache entries live in the project's `.gradle/configuration-cache/` directory.
  They can contain values read during configuration, such as environment variables, system
  properties and credentials held in task state.
- The entries are encrypted with a key from the Gradle user home's `caches/<version>/cc-keystore/`
  directory, or from the `GRADLE_ENCRYPTION_KEY` environment variable. Anyone with both the
  entries and the key can read them.

This action never caches `.gradle/` directories of the project, and always excludes the keystore
(see [Hard cache safety exclusions](#hard-cache-safety-exclusions)). Other workflow steps can still
move these files off the runner:

- Do not upload the project's `.gradle/` directory or the whole workspace with
  `actions/upload-artifact`, including in "upload on failure" debugging steps.
- Do not combine this action with another step that caches the Gradle user home, such as
  `actions/cache` on `~/.gradle` or the `cache: gradle` input of `actions/setup-java`. Such a step
  can save the keystore.
- Do not define `GRADLE_ENCRYPTION_KEY` as a repository or organization secret. It is needed
  only to share entries between machines; a shared key makes any leaked entry readable.
- Read secrets lazily in build logic, for example with `providers.environmentVariable(...)` wired
  into a task property, instead of reading their values during configuration.
- In `workflow_run` workflows, which run with secrets, do not download a pull-request build's
  workspace or `.gradle/` directory.

On ephemeral runners, entries are rarely reused because every job starts from a fresh checkout.
Gradle's configuration-cache
[read-only mode](https://docs.gradle.org/current/userguide/configuration_cache_enabling.html#config_cache:usage:read_only)
avoids storing entries that no later build loads.

### Self-hosted runners and pull requests {#self-hosted-runners}

Ephemeral GitHub-hosted runners discard the workspace and the build tool's user home after each
job. Persistent self-hosted runners keep them, so state written by one job is visible to later
jobs on the same runner:

- Gradle configuration-cache entries and their key, which may contain secrets from trusted jobs.
- Init scripts, wrapper distributions, dependencies and Maven local-repository content, which a
  pull-request build could modify for a later trusted build.

Read-only mode stops pull-request builds from saving the shared cache, but it does not protect
state that stays on the runner. This action is not a sandbox for build code. Run pull-request
builds and trusted builds with secrets on separate runners, or use ephemeral or just-in-time
runners, or remove the workspace and the build tool's user home between jobs.

When this action runs for a `pull_request` or `pull_request_target` event on a self-hosted runner,
its prepare step adds a note to the job summary that links to this section.

### Hard cache safety exclusions

The following paths are excluded from every active partition unconditionally and cannot be overridden.

**Gradle**

| Pattern                | Reason                                                                  |
| ---------------------- | ----------------------------------------------------------------------- |
| `**/*.lock`            | PID-bearing files that cause hangs if restored on another runner        |
| `caches/*/cc-keystore` | Configuration-cache encryption key material                             |
| `caches/journal-1/**`  | Gradle's local-only file-access journal; migrating it causes corruption |

**Maven**

| Pattern                         | Reason                                                                  |
| ------------------------------- | ----------------------------------------------------------------------- |
| `**/*.lastUpdated`              | Artifact failure/check state that can suppress retries after restore    |
| `**/resolver-status.properties` | Metadata update-check timestamps and errors; omit to allow fresh checks |
| `**/*.lock`                     | Transient Resolver synchronization state                                |

Maven origin markers (`_remote.repositories`) remain cached. Changed files under `repository/`
carry their complete managed directory in worker packages; different worker views of the same
directory fail aggregation by default, even with duplicate-path overrides. GC retains a managed directory
while any sibling survives. Partial-directory exclusions cannot leave excluded artifact bytes
beside a replaced or deleted marker: source capture, aggregation, and GC reject such directories,
and custom-exclusion restores validate the existing tree before extraction. Whole-directory
exclusions remain supported. See [Maven caching patterns](../maven-caching-patterns/) for topology,
snapshot/local-install exclusions, and cold-seeding guidance.

The explicit Maven `conflict-handling: choose-worker-directory` partition policy
can instead select one complete producer view per immediate directory. It keeps
the winning marker with that worker's bytes and discards losing contributions;
it does not parse or union origin claims. This can lose offline availability or
local installs. Target completeness, excluded-sibling checks, and package
verification remain enforced. See [configuration](../configuration/).
