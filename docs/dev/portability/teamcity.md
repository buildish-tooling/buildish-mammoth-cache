---
title: TeamCity Support
weight: 50
description: Architecture notes, verified platform facts and open items for adding TeamCity provider support.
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

> [!IMPORTANT]
> This is an unverified draft assessment based on documentation only. It has not been tested
> against a TeamCity server, and no TeamCity support is planned or implemented. Several statements
> are marked _unverified_ and are listed under [Open items](#open-items).

TeamCity (JetBrains) is widely used for large JVM builds, both on-premises and as TeamCity Cloud.
All eight seam interfaces can be implemented without changes to the shared core, with three
caveats:

- TeamCity has no scriptable, key-addressed cache service. The base cache needs an external store.
- Worker and aggregator jobs are separate builds with separate build IDs. The GitHub-shaped
  artifact lookup scope (`runId`) must be generalized to a build chain.
- TeamCity does not isolate pull request writes from the shared cache. Write isolation must come
  from store-side credentials or server configuration.

Platform facts below were checked against the TeamCity 2026.3 documentation (On-Premises and
Cloud) in December 2026. Items marked _unverified_ are not stated in the documentation and need a
test against a real server.

## Value depends on the agent model

Persistent on-premises agents keep `~/.gradle` and `~/.m2` between builds, so a dependency cache
adds less there. The main targets are agents that start empty: cloud-profile agents that terminate
after one build, and JetBrains-hosted agents on TeamCity Cloud.

TeamCity exposes `teamcity.agent.ephemeral`, which "returns true for cloud agents whose 'After the
first build' terminate condition is enabled". This maps onto the `selfHostedRunner` handling and
the persistent-runner rules in [Filesystem and lifecycle requirements](../filesystem/). Whether
JetBrains-hosted agents are fresh for every build is _unverified_.

## Native TeamCity distribution and caching

This section describes what TeamCity users already have, so a TeamCity adapter can be judged
against it.

### Distribution

- **Build chains.** Snapshot dependencies control order and revision synchronization; artifact
  dependencies pass files. Each build in a chain has its own build ID.
- **[Parallel Tests](https://www.jetbrains.com/help/teamcity/parallel-tests.html).** Splits a test
  suite into batches that run on separate agents. The triggered build "will be transformed into a
  composite build with dependencies on the builds from the generated build configurations". Gradle
  and Maven need no step changes. Splitting needs test statistics from at least one earlier build.
- **[Matrix Build](https://www.jetbrains.com/help/teamcity/matrix-build.html).** Generates one
  build per combination of parameter values (predefined: `os`, `arch`, `env.JAVA_HOME`). The
  generated builds normally run in parallel on several agents.

### Caching

- **Persistent agent homes.** The default. Gradle's
  [TeamCity guide](https://docs.gradle.org/current/userguide/teamcity.html) states that
  `~/.gradle` "is preserved between builds on the same agent", including dependencies, wrapper
  distributions and the local build cache. For distributed or cloud agents it suggests a remote
  build cache, a repository manager and the configuration cache. The Maven runner's "Artifact
  repository" setting selects a per-agent (default, shared by all configurations on the machine),
  per-build-configuration or Maven-default local repository.
- **[Maven Cache, Gradle Cache and NuGet Cache](https://www.jetbrains.com/help/teamcity/2025.03/dependency-caches.html)
  build features.** Documented for 2025.03. The unversioned and 2026.3 URLs of that page return
  404, so the current status of these features is _unverified_. As documented for 2025.03:
  - Gradle caches only `~/.gradle/caches/modules-<version>`; Maven caches the local repository.
  - Scope is one build configuration, shared between steps of the same build.
  - A cache is invalidated when the steps using it or the project dependency list change, and it
    is pruned and republished every 30 days.
  - "The cache is only published if the build was successful."
  - With Parallel Tests or Matrix Build, "each of these dynamically generated builds publish an
    identical cache" (TW-89837). Parallel builds do not merge their changes.
  - The features are "most effective on short-lived agents that terminate after a single build".
  - Branch and pull request behavior is not stated.
- **[Build Cache](https://www.jetbrains.com/help/teamcity/build-cache.html) build feature.** One
  named, path-based archive per feature, shared within a project, with "Publish only if changed".
  See the `BaseCacheBackend` assessment below.
  Which build's cache is restored, branch and pull request scoping, and parameter references in
  the cache name are not stated.
- **TeamCity Pipelines.** The separate Pipelines product has a per-job dependency cache. A 2024
  blog post announced its deprecation, while the Pipelines documentation still describes it.
- **Multinode caches (2026.3)** share server-side data between TeamCity server nodes through a
  Redis-compatible server. They are unrelated to build caching.

### Where Mammoth differs

| Need                               | Native TeamCity                                   | Mammoth                                       |
| ---------------------------------- | ------------------------------------------------- | --------------------------------------------- |
| Parallel batches and matrix builds | Each generated build publishes an identical cache | Workers upload deltas; an aggregator merges   |
| Branch and pull request fallback   | Not documented                                    | Current ref, then base ref, then default ref  |
| Pull request writes                | Not documented                                    | Read-only restore                             |
| Gradle wrapper                     | Not covered by the Gradle Cache feature           | Checksum- and signature-verified provisioning |
| Unchanged builds                   | "Publish only if changed" (Build Cache feature)   | No publication                                |

Mammoth adds the least on persistent agents, where the agent home already acts as the cache. It
adds the most on ephemeral agents combined with Parallel Tests or Matrix Build.

The parent of a Parallel Tests or Matrix Build run is a composite build, which is not expected to
run steps of its own; the pages read do not confirm this. A Mammoth aggregator then needs its own
build configuration that depends on the generated builds. Whether a build configuration can
declare a snapshot dependency on generated batch or matrix builds is _unverified_.

## Interface assessment

### `BaseCacheBackend` (`src/cache/backend.ts`) — external store required

The [Build Cache](https://www.jetbrains.com/help/teamcity/build-cache.html) build feature cannot
back this interface:

- A cache is identified only by a "Cache Name", and "one Build Cache feature can publish and use
  only one cache archive". There are no keys, so no newest-prefix restore.
- Paths are declarative publishing rules. No service message or REST API publishes or restores a
  cache from a script.
- Caches are hidden artifacts scoped to one project. Which build's cache is restored, and whether
  caches are separated by branch, is not documented.

TeamCity build artifacts are not a usable substitute either:

- `##teamcity[publishArtifacts ...]` uploads "in the background, which can take time", with no
  documented completion signal, so a save cannot be confirmed.
- The REST API has no artifact upload endpoint and no single-artifact delete.

As for [Jenkins](../jenkins/) and [Bitbucket Pipelines](../bitbucket/), use an external
object store (S3-compatible, Artifactory or Nexus). An adapter written once for such a store can
serve all three providers.

### `WorkflowArtifactBackend` (`src/delta/backend.ts`) — fits, with a lookup-scope change

The distributed model maps onto a build chain: each worker is a build configuration, and the
aggregator has [snapshot dependencies](https://www.jetbrains.com/help/teamcity/snapshot-dependencies.html)
on the workers.

| Operation          | TeamCity equivalent                                                                                                          |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `uploadArtifact`   | `##teamcity[publishArtifacts '<path>']` service message (unconfirmed upload)                                                 |
| `listArtifacts`    | `GET /app/rest/builds?locator=snapshotDependency:(to:(id:<id>))`, then each build's `GET /app/rest/builds/id:<id>/artifacts` |
| `downloadArtifact` | `GET /app/rest/builds/id:<id>/artifacts/content/<path>` (or `.../artifacts/files<path>`)                                     |
| `deleteArtifact`   | Not available; retention is controlled by clean-up rules                                                                     |

Differences from the GitHub backend:

- **No shared run ID.** Each build in a chain has its own build ID, and the documentation describes
  no chain-wide identifier. "Artifacts of this run" becomes "artifacts of the builds this build
  depends on". `ArtifactLookupScope` (`token`, `runId`, `repository`) needs a provider-neutral
  form. This is the "missing abstraction" case in [CI Abstraction Layer](../../../architecture/ci-abstraction/).
- **No artifact ID.** Artifacts are addressed by build ID plus path, so `WorkflowArtifactDescriptor.id`
  needs a synthetic value or a different key type.
- **No digest.** REST file entries carry `size` and `modificationTime` but no hash. `digest` is
  already nullable, and delta hashes are verified by the shared core.
- **Retention.** `supportsRetentionDays` is `false`. Clean-up rules work per project or build
  configuration, not per artifact.
- **Deletion.** Uploads cannot be removed individually. Abandoned delta artifacts stay until
  clean-up.
- **Branch filter.** Build locators return only default-branch builds unless `branch:default:any`
  or an explicit branch is given.

The two documented download paths (`artifacts/content/<path>` in the guide,
`artifacts/files{path}` in the API reference) need a test to confirm which one to use.

REST calls can authenticate with `system.teamcity.auth.userId` / `system.teamcity.auth.password`.
These are generated per build, valid only while it runs, and have "limited permissions which allow
build-related operations", with downloading artifacts of other builds as the stated purpose.
Whether they also allow the build and artifact listing calls above is _unverified_.

### `HostStateStore` (`src/host/types.ts`) — file under the build temp directory

TeamCity has no state API. Prepare writes a JSON file under `system.teamcity.build.tempDir` and
finalize reads it back. Both steps run in the same build on the same agent, so the successful-main
handoff rules in [Filesystem and lifecycle requirements](../filesystem/) apply unchanged. The
temp directory "is cleaned after the build".

### `HostReporter`, `HostInputSource`, `HostOutputSink`, `ReportSink` — service messages

| Adapter           | TeamCity equivalent                                                                    |
| ----------------- | -------------------------------------------------------------------------------------- |
| `HostReporter`    | stdout; `##teamcity[blockOpened name='...']` / `##teamcity[blockClosed name='...']`    |
| `HostInputSource` | Build parameters passed as environment variables, or the build properties file         |
| `HostOutputSink`  | `##teamcity[setParameter name='...' value='...']`                                      |
| `ReportSink`      | HTML artifact shown as a report tab; `##teamcity[buildStatisticValue ...]` for metrics |

### `CiPlatformAdapter` / `CiJobContext` (`src/ci/types.ts`) — mostly covered

The adapter can read all values from the file named by `TEAMCITY_BUILD_PROPERTIES_FILE`.

| `CiJobContext` field      | TeamCity source                                                                 |
| ------------------------- | ------------------------------------------------------------------------------- |
| `runId`                   | `system.teamcity.build.id`                                                      |
| `runAttempt`              | None; a re-run is a new build. `teamcity.build.triggeredBy` is descriptive only |
| `jobName`                 | Build configuration name or ID                                                  |
| `resolvedRefName`         | `teamcity.build.branch`                                                         |
| `defaultBranch`           | `teamcity.build.branch.is_default`                                              |
| `isPullRequest`           | `teamcity.pullRequest.number` present (Pull Requests build feature)             |
| `baseRefName`             | `teamcity.pullRequest.target.branch`                                            |
| `runnerOs` / `runnerArch` | `teamcity.agent.jvm.os.name` / `teamcity.agent.jvm.os.arch`                     |
| `selfHostedRunner`        | Derived from `teamcity.agent.ephemeral`                                         |
| `tempDirectory`           | `system.teamcity.build.tempDir`                                                 |
| `workspace`               | Checkout directory                                                              |
| Execution URL             | `env.BUILD_URL`                                                                 |

`teamcity.pullRequest.source.branch` is set only when the source repository is the target
repository, so it is absent for fork pull requests.

## Finalize phase — step execution condition

TeamCity has no main/post hook. A Mammoth build uses three steps: prepare, the build, and finalize.
The [step execution conditions](https://www.jetbrains.com/help/teamcity/configuring-build-steps.html)
include "Even if some of the previous steps failed" and "Always, even if build stop command was
issued". The choice for finalize depends on how a stopped build interacts with the interrupted
main/post rules. Users can reorder or remove steps, so packaging should fix the order (see below).

## Pull request write isolation

On GitHub Actions the cache service itself prevents pull request runs from writing the shared base
cache. TeamCity offers no equivalent: a pull request build runs with the same store credentials as
a default-branch build, so Mammoth's own "do not save on pull requests" decision would be advisory.

[Untrusted Builds](https://www.jetbrains.com/help/teamcity/untrusted-builds.html) can cancel or
hold external contributors' builds for approval, but only for GitHub and GitLab, and only decides
whether a build runs at all. Real isolation needs one of:

- read-only store credentials for pull request builds, for example a separate build configuration
  or parameter context that holds no write token;
- a store that enforces write access by branch.

`docs/threat-model.md` and the user security guide need a TeamCity section before release.

## Packaging and distribution

- **Node.js.** JetBrains-hosted agents ship Node.js 22 and 24, Docker and JDKs 8 to 25. On-premises
  agents need Node.js installed or a Docker-wrapped step. A built-in Node.js runner is _unverified_;
  the documentation recommends the generic script step.
- **Recipes.** Meta-runners were renamed to recipes in 2025.03 and still work. Recipes are XML or
  YAML, and YAML recipes can be shared on JetBrains Marketplace. Whether a recipe can bundle the
  `dist/` scripts is _unverified_. If not, the recipe downloads a pinned release at runtime.
- **Options, in increasing cost:**
  1. Kotlin DSL snippet in the docs, running the released scripts.
  2. Recipe that fixes the prepare/build/finalize step order.
  3. TeamCity plugin.
  4. JVM port, evaluated in [Kotlin Multiplatform](../../kotlin-multiplatform/) and not recommended.

## Open items

- Test which REST calls the build-level credentials allow.
- Confirm the artifact download path.
- Confirm whether JetBrains-hosted agents are fresh per build (`teamcity.agent.ephemeral`).
- Confirm whether recipes can bundle files.
- Choose the finalize execution condition.
- Generalize `ArtifactLookupScope` and the artifact ID type.
- Design pull request write isolation for the external store.
- Confirm whether the Maven Cache and Gradle Cache build features still exist after 2025.03.
- Test Build Cache branch and pull request scoping, and parameter references in the cache name.
- Confirm how an aggregator can depend on Parallel Tests batch builds and Matrix Build builds.

## Sources

- [Build Cache](https://www.jetbrains.com/help/teamcity/build-cache.html)
- [Service Messages](https://www.jetbrains.com/help/teamcity/service-messages.html)
- [Predefined Build Parameters](https://www.jetbrains.com/help/teamcity/predefined-build-parameters.html)
- [Pull Requests](https://www.jetbrains.com/help/teamcity/pull-requests.html)
- [Untrusted Builds](https://www.jetbrains.com/help/teamcity/untrusted-builds.html)
- [Configuring Build Steps](https://www.jetbrains.com/help/teamcity/configuring-build-steps.html)
- [Working with Recipes](https://www.jetbrains.com/help/teamcity/working-with-meta-runner.html)
- [Pass Data in a Chain](https://www.jetbrains.com/help/teamcity/artifact-dependencies.html)
- [Snapshot Dependencies](https://www.jetbrains.com/help/teamcity/snapshot-dependencies.html)
- [REST: Manage Finished Builds](https://www.jetbrains.com/help/teamcity/rest/manage-finished-builds.html),
  [Build Locators](https://www.jetbrains.com/help/teamcity/rest/get-build-details.html),
  [File entity](https://www.jetbrains.com/help/teamcity/rest/file.html)
- [JetBrains-hosted Agents](https://www.jetbrains.com/help/teamcity/cloud/jetbrains-hosted-agents.html)
- [Parallel Tests](https://www.jetbrains.com/help/teamcity/parallel-tests.html)
- [Matrix Build](https://www.jetbrains.com/help/teamcity/matrix-build.html)
- [Dependency Caches (2025.03)](https://www.jetbrains.com/help/teamcity/2025.03/dependency-caches.html)
- [Maven runner](https://www.jetbrains.com/help/teamcity/maven.html)
- [Gradle: TeamCity](https://docs.gradle.org/current/userguide/teamcity.html)
- [TeamCity Pipelines: Optimizations](https://www.jetbrains.com/help/teamcity/pipelines/optimizations.html)
- [Upgrade Notes](https://www.jetbrains.com/help/teamcity/upgrade-notes.html)
