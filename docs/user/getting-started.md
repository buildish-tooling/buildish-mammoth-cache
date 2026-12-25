---
title: Getting Started
weight: 10
description: What this action does, how to add it to a workflow, and how it works under the hood.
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

Gradle dependency metadata is cached by default in `dependency-metadata`. A standalone job owns
its complete snapshot automatically. On a cache miss, that partition starts empty.
For distributed jobs, [select a metadata writer](../distributed-jobs/#gradle-metadata-writer) using the
same partition configuration in every job. Without a configured writer, the aggregator publishes its
own complete snapshot; ordinary workers' metadata updates are omitted.

## What this action does

This action speeds up JVM builds on CI by caching the build tool's local artifact store between
runs. On each run it:

1. **Restores** the cache before the build so the build tool finds its dependencies already in
   place.
2. **Publishes** a new complete immutable cache generation after a material change. Unchanged hits
   do not create duplicate entries.

Two job modes are available for both build tools:

- **[Single-job](../single-job/)** — one build job per workflow run. The action wraps that job and
  handles everything automatically.
- **[Distributed multi-job](../distributed-jobs/)** — multiple parallel build jobs. Each job
  uploads only the delta it produced; a dedicated aggregator job merges all deltas into the next
  cache entry so no job's work is lost.

### Gradle

For Gradle the action caches `GRADLE_USER_HOME` and additionally:

- **Provisions** any missing `gradle-wrapper.jar` files, verifying each one with a SHA-256
  checksum and a PGP signature before writing it to disk. See
  [Security](../security/#gradle-wrapper-verification) for details.

### Maven

For Maven the action caches the Maven user home (`~/.m2` by default, or the path set by
`maven-user-home`), including the local repository under `repository/` and Maven Wrapper downloads
under `wrapper/dists/`. No wrapper provisioning is performed — Maven's own bootstrap is handled by
the runner environment or `actions/setup-java`.

Build-output caching requires a separately configured Maven extension. See
[goal-level incremental caching](../maven-caching-patterns/#goal-level-incremental-caching)
for how it relates to Mammoth's repository caching.

## Workflow shape

For an existing workflow, first use [Adoption and Migration](../adoption/) to choose cache owners,
preserve write restrictions and define a small pilot.

Place the action step before the first Gradle or Maven invocation and before any step that
populates the managed cache area.

### Pin a release

In released docs, the examples pin their release: the full commit SHA that its tag points to,
followed by the version as a comment. Development docs describe unreleased changes, so they show
`<release-sha>` instead. Replace it with the full commit SHA that a release tag points to, and keep
the version in a comment:

```yaml
- uses: buildish-tooling/buildish-mammoth-cache/actions/github/gradle@<release-sha> # vX.Y.Z
```

The example workflows under `examples/` in the repository always use `<release-sha>`.

Releases and candidates are listed on
[GitHub Releases](https://github.com/buildish-tooling/buildish-mammoth-cache/releases). To get the
commit SHA of a tag, run:

```shell
git ls-remote https://github.com/buildish-tooling/buildish-mammoth-cache 'refs/tags/vX.Y.Z^{}'
```

Only release and candidate tags point to commits that contain the generated `dist/` bundles the
action runs. Commits on `main`, including the "Source commit" named in the release notes, do not,
and fail as action refs. The tags are annotated, so use the `^{}` line above, not the tag object's
own SHA. Dependabot and Renovate can keep the SHA and the version comment up to date.

Leave dependency caching disabled in `actions/setup-java` and remove any other restore that
populates the same cache area. JDK installation and settings-only setup can run before Mammoth
when they leave the enabled partitions empty. Existing directories and settings outside those
partitions are allowed. Mammoth rejects existing managed files and preserves them. See
[restore admission failures](../troubleshooting/#restore-admission-failures) for dedicated-home examples.

The examples set `verify-signature: true`, so the job fails if the signature of a downloaded JDK
cannot be verified. Remove the line if you use a distribution other than `temurin` or `microsoft`;
see [JDK signature checks](../security/#jdk-signature-checks).

Cache and same-run delta artifact operations use job-scoped Actions runtime credentials, so they do
not require `actions: write`. The examples grant only `contents: read` for checkout. See
[Security](../security/) for the full permissions boundary.

The action defaults to **read-only** on `pull_request` and `pull_request_target` events, so
cache writes from untrusted forks are automatically suppressed. Repository config can make this
policy stricter but cannot lower the pull-request floor; only a direct workflow input can do that.
Read-only jobs still restore base files and must meet the same prepare preconditions. Read-only
workers upload nothing, and read-only aggregators skip artifact exchange.

### Gradle

```yaml
jobs:
  build:
    runs-on: ubuntu-latest
    permissions:
      contents: read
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

```yaml
jobs:
  build:
    runs-on: ubuntu-latest
    permissions:
      contents: read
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

## How it works

The action runs twice per job: a **prepare** step before the build and a **finalize** step after.
Prepare records a cutoff after restore; finalize observes metadata after the build. Workers
exchange assumed changed files and usage paths; eligible writers save complete generations when
required. Filesystem and clock behavior make activity detection best-effort.

```mermaid
sequenceDiagram
    participant P as prepare
    participant B as Your build steps
    participant F as finalize

    P->>P: restore cache
    note over P: Gradle only: provision gradle-wrapper.jar
    P->>P: record activity cutoff
    P-->>B: hand off
    B->>B: build runs …
    B-->>F: job post step
    F->>F: scan metadata before own reads
    F->>F: freeze upsert, used and GC decisions
    F->>F: publish complete generation if required
```

For distributed multi-job builds, worker jobs upload their delta as a workflow artifact instead of
saving the cache directly. An aggregator job then merges all worker deltas into a single cache
entry. See [Distributed multi-job](../distributed-jobs/) for details.
