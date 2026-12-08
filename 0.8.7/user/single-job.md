---
title: Single-Job Builds
weight: 20
description: Using Buildish Mammoth Cache in a workflow with a single build job.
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

Single-job mode (`job-mode: standalone`, which is the default) is the right choice when your
workflow runs one build job at a time. The action restores the newest compatible immutable
generation before the build and publishes a new complete generation only when managed state
materially changes.

Run Mammoth before any Gradle or Maven invocation or competing cache restore.
Use a [fresh dedicated home](../troubleshooting/#restore-admission-failures) on persistent runners.
Prepare requires empty managed partitions even when the job is read-only.

## Gradle

For Gradle, the prepare step additionally provisions any missing wrapper JARs before handing off
to your build.

```mermaid
sequenceDiagram
    participant P as prepare
    participant B as ./gradlew build
    participant F as finalize

    P->>P: restore cache (or cold start)
    P->>P: provision gradle-wrapper.jar
    P-->>B: hand off
    B-->>F: build complete
    F->>F: compare material state
    F->>F: publish complete generation if required
```

### Minimal workflow

The action ref pins a release; see [Pin a release](../getting-started/#pin-a-release).

```yaml
jobs:
  build:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@93cb6efe18208431cddfb8368fd83d5badbf9bfd
      - uses: actions/setup-java@be666c2fcd27ec809703dec50e508c2fdc7f6654
        with:
          distribution: temurin
          java-version: '21'
      - uses: buildish-tooling/buildish-mammoth-cache/actions/github/gradle@{{< buildish-component-release field="gitHubActionsRef" >}}
      - run: ./gradlew build
```

### Config file

```yaml
# .github/buildish-mammoth-gradle.yml
cache-key-prefix: my-project-gradle-
wrapper-properties-files: gradle/wrapper/gradle-wrapper.properties
```

```yaml
steps:
  - uses: actions/checkout@93cb6efe18208431cddfb8368fd83d5badbf9bfd
  - uses: buildish-tooling/buildish-mammoth-cache/actions/github/gradle@{{< buildish-component-release field="gitHubActionsRef" >}}
    with:
      config-file: .github/buildish-mammoth-gradle.yml
  - run: ./gradlew build
```

## Maven

For Maven the prepare step restores the local repository and finalize publishes a complete new
generation when the managed repository materially changes. No wrapper provisioning is performed.

```mermaid
sequenceDiagram
    participant P as prepare
    participant B as mvn verify
    participant F as finalize

    P->>P: restore cache (or cold start)
    P-->>B: hand off
    B-->>F: build complete
    F->>F: compare material state
    F->>F: publish complete generation if required
```

### Minimal workflow

The action ref pins a release; see [Pin a release](../getting-started/#pin-a-release).

```yaml
jobs:
  build:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@93cb6efe18208431cddfb8368fd83d5badbf9bfd
      - uses: actions/setup-java@be666c2fcd27ec809703dec50e508c2fdc7f6654
        with:
          distribution: temurin
          java-version: '21'
      - uses: buildish-tooling/buildish-mammoth-cache/actions/github/maven@{{< buildish-component-release field="gitHubActionsRef" >}}
      - run: mvn verify
```

### Config file

```yaml
# .github/buildish-mammoth-maven.yml
cache-key-prefix: my-project-maven-
```

```yaml
steps:
  - uses: actions/checkout@93cb6efe18208431cddfb8368fd83d5badbf9bfd
  - uses: buildish-tooling/buildish-mammoth-cache/actions/github/maven@{{< buildish-component-release field="gitHubActionsRef" >}}
    with:
      config-file: .github/buildish-mammoth-maven.yml
  - run: mvn verify
```

## Pull-request read-only mode

Both actions automatically switch to read-only on `pull_request` and `pull_request_target`
events — no configuration needed. In read-only mode the cache is restored as normal but the
finalize step skips the save, preventing untrusted fork code from poisoning the cache.

You can also force read-only mode explicitly with `read-only: true` for any event, or opt out
with a direct `read-only: false` workflow input when you have a controlled-fork trust setup. A
checked-out config file cannot lower the pull-request safety floor.

## Next steps

- [GitHub Dependency Submission](../dependency-submission/) — Gradle and Maven submission recipes
- [Configuration Reference](../configuration/) — all inputs and config-file options
- [Cache Partitions](../cache-partitions/) — customize which parts of the build tool cache are saved
- [Distributed multi-job builds](../distributed-jobs/) — if you run multiple build jobs in parallel
