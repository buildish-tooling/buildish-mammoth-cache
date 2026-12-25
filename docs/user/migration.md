---
title: Migrating from Other Caches
weight: 16
description: Replace setup-gradle, setup-java or actions/cache dependency caching with Mammoth, step by step.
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

This page shows the workflow changes needed to replace an existing dependency cache with Mammoth.
Each section starts from a common workflow and shows the result. Before migrating a production
workflow, choose a topology and plan a pilot with [Adoption and Migration](../adoption/).

Every migration follows the same rules:

- **One cache owner.** Mammoth must be the only step that restores or saves the managed cache area.
  Remove or disable the previous cache and keep the rest of the setup the build needs.
- **Mammoth runs first.** Place it before the first Gradle or Maven invocation and before any step
  that writes into the managed cache area.
- **Start cold.** Mammoth does not read existing caches from other tools. The first run on each ref
  starts empty and publishes the first generation.
- **Pin a release.** Use the full commit SHA of a release tag; see
  [Pin a release](../getting-started/#pin-a-release).

## From `actions/setup-java` caching

With its `cache` input, `actions/setup-java` caches Gradle or Maven dependencies, wrapper
distributions and, since v6, the JDKs it downloads. Keep the step for the JDK, remove the `cache`
input, and add Mammoth after it.

Mammoth does not cache JDKs. To keep caching downloaded JDKs, set `cache-jdk: true` on
`actions/setup-java`; that cache does not overlap with Mammoth's.

The snippets on this page also set `verify-signature: true`, which works only for some JDK
distributions. See [JDK signature checks](../security/#jdk-signature-checks).

### Gradle

Before:

```yaml
steps:
  - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
  - uses: actions/setup-java@d1374f8ac74474200d16ef8ecee22c7ae7a51880 # v6.3.0
    with:
      distribution: temurin
      verify-signature: true
      java-version: '21'
      cache: gradle
  - run: ./gradlew build
```

After:

```yaml
steps:
  - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
  - uses: actions/setup-java@d1374f8ac74474200d16ef8ecee22c7ae7a51880 # v6.3.0
    with:
      distribution: temurin
      verify-signature: true
      java-version: '21'
  - uses: buildish-tooling/buildish-mammoth-cache/actions/github/gradle@{{< buildish-component-release field="gitHubActionsRef" >}}
  - run: ./gradlew build
```

### Maven

Before:

```yaml
steps:
  - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
  - uses: actions/setup-java@d1374f8ac74474200d16ef8ecee22c7ae7a51880 # v6.3.0
    with:
      distribution: temurin
      verify-signature: true
      java-version: '21'
      cache: maven
  - run: mvn verify
```

After:

```yaml
steps:
  - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
  - uses: actions/setup-java@d1374f8ac74474200d16ef8ecee22c7ae7a51880 # v6.3.0
    with:
      distribution: temurin
      verify-signature: true
      java-version: '21'
  - uses: buildish-tooling/buildish-mammoth-cache/actions/github/maven@{{< buildish-component-release field="gitHubActionsRef" >}}
  - run: mvn verify
```

Mammoth manages the Maven user home (`~/.m2` by default), including `repository/` and the Maven
Wrapper downloads under `wrapper/dists/`. A `settings.xml` written by `setup-java` stays outside
the managed partitions and is allowed. See [Keep Maven's scope clear](../adoption/#keep-mavens-scope-clear).

### What changes

| Behavior        | `setup-java` cache                                    | Mammoth                                                                                         |
| --------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Cache key       | Hash of the build files                               | Content-fingerprinted family and per-ref lineage; no build-file hash                            |
| After a key hit | Nothing is saved, even when the build downloaded more | A new generation is published when managed content changed                                      |
| Pull requests   | Can save into the pull request's own scope            | Read-only by default                                                                            |
| Old files       | Kept until the key changes                            | Removed by [timestamp GC](../cache-partitions/#timestamp-garbage-collection) before publication |
| Parallel jobs   | Each job saves its own entry, first save wins         | Optional [distributed mode](../distributed-jobs/) merges every job's changes                    |

## From `gradle/actions/setup-gradle`

`setup-gradle` combines several features. Mammoth replaces its Gradle User Home caching. Check
the other features your workflow uses before switching:

| `setup-gradle` feature                         | With Mammoth                                                                                                                                                                                                                                 |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gradle User Home caching                       | Replaced by Mammoth.                                                                                                                                                                                                                         |
| Wrapper JAR validation                         | Mammoth verifies the `gradle-wrapper.jar` files it provisions; see [wrapper verification](../security/#gradle-wrapper-verification). It does not check JARs committed to the repository; keep `gradle/actions/wrapper-validation` for those. |
| Gradle version provisioning (`gradle-version`) | Not provided. Use the Gradle Wrapper.                                                                                                                                                                                                        |
| Dependency graph                               | Use a separate [dependency submission](../dependency-submission/) job.                                                                                                                                                                       |
| Job summaries and build scan publishing        | Not provided by Mammoth.                                                                                                                                                                                                                     |

### Replace the step

Before:

```yaml
steps:
  - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
  - uses: actions/setup-java@d1374f8ac74474200d16ef8ecee22c7ae7a51880 # v6.3.0
    with:
      distribution: temurin
      verify-signature: true
      java-version: '21'
  - uses: gradle/actions/setup-gradle@e8fca55a592a1b6a1217db26eec54c8faaf5aceb # v6.5.0
  - run: ./gradlew build
```

After:

```yaml
steps:
  - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
  - uses: actions/setup-java@d1374f8ac74474200d16ef8ecee22c7ae7a51880 # v6.3.0
    with:
      distribution: temurin
      verify-signature: true
      java-version: '21'
  - uses: buildish-tooling/buildish-mammoth-cache/actions/github/gradle@{{< buildish-component-release field="gitHubActionsRef" >}}
  - run: ./gradlew build
```

### Keep the write policy

By default, `setup-gradle` saves the cache only on the default branch; other branches restore it
read-only. Mammoth is read-only only for pull-request events by default. Pushes to other branches
publish generations in their own ref lineage and fall back to the default branch's cache on
restore. See [ref lineage](../../architecture/cache-keys/#ref-lineage).

To keep the `setup-gradle` behavior, make other refs read-only:

```yaml
- uses: buildish-tooling/buildish-mammoth-cache/actions/github/gradle@{{< buildish-component-release field="gitHubActionsRef" >}}
  with:
    read-only: ${{ github.ref != format('refs/heads/{0}', github.event.repository.default_branch) }}
```

`cache-read-only: true` on `setup-gradle` corresponds to Mammoth's
[`read-only`](../configuration/#read-only) input. Mammoth has no equivalent of `cache-write-only`.

## From `actions/cache`

Remove every `actions/cache` step that restores or saves `~/.gradle/caches`, `~/.gradle/wrapper`,
`~/.m2/repository` or another path inside the managed cache area. Then add Mammoth as in the
sections above. Keep `actions/cache` steps for unrelated paths, such as Node.js modules.

If a remaining step restores files into a managed partition before Mammoth runs, Mammoth's
prepare step fails and leaves those files in place. See
[restore admission failures](../troubleshooting/#restore-admission-failures).

## Matrix and parallel jobs

The examples above migrate one job. Workflows with several jobs or a matrix can keep that shape
with one writer, or collect every job's contributions with distributed mode. See
[Choose a topology and owner](../adoption/#choose-a-topology-and-owner) and
[Distributed multi-job](../distributed-jobs/).

## Roll back

Restore the previous cache step and remove Mammoth. Mammoth's cache entries use their own keys and
do not interfere with the previous cache; they expire under GitHub's cache eviction or can be
deleted in the repository's Actions cache settings.
