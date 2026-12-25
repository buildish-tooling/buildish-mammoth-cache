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

# Changelog

## Unreleased

- Add the `overlay-fs-active` prepare output. It is `true` when prepare mounted OverlayFS for the
  job (the Gradle user home, or Maven's local `repository/`) and `false` otherwise, including
  after a recoverable mount failure or when the job is not eligible.
- Pin every third-party action in the user docs and example workflows to the commit SHA of a
  current release. The `actions/setup-java` steps now set `verify-signature: true`, so a JDK
  download whose signature cannot be verified fails the job.

## 0.8.7

- Retry a busy OverlayFS unmount at the end of post for up to a minute instead of failing at
  once. Processes started by the stopped build, such as a Kotlin compile daemon, can keep files
  under the managed home open for a moment after quiescence. Post now lists the processes that
  still use the managed home in a warning, or in the error when the unmount keeps failing.
  When prepare rolls back a failed OverlayFS activation, it retries a busy unmount for up to
  5 seconds.
- Exclude the Gradle wrapper's `<distribution>.zip.lck` download lock from the `wrapper-dists`
  partition. Every wrapper run touched it, so each Gradle job captured and uploaded it as a changed
  file. The changed partition definition gives `wrapper-dists` a new compatibility key, so the
  first run after upgrading saves that partition again.
- Keep the Gradle init script that Mammoth installs identical across jobs. It used to contain the
  job's invocation id and registration directory, so Gradle compiled it again in every job, and
  each job captured and uploaded the new compiled classes from the `groovy-dsl` and
  `module-support` partitions, even when the commit did not touch the Gradle build. These values
  now come from a separate file under `init.d/.buildish-mammoth-cache/`.
- Keep the runner temp directory out of the Gradle init script and build-service script as well, so
  runners with different `RUNNER_TEMP` paths, such as self-hosted ones, share compiled-script cache
  entries. The scripts read the path from a file in `init.d/.buildish-mammoth-cache/` instead.

## 0.8.6

- Wait up to the existing five-second settle interval after `gradle --stop` when a Java process
  cannot be classified, not only when a Gradle daemon is still running. Gradle worker processes
  started with an `@argfile`, for example, could still be exiting, and the post step used to skip
  the upload at once with `Ambiguous Java main-class arguments.`
- Name the process ID and a fixed cause, such as `argument file before main class`, in
  skipped-upload warnings on Linux, Windows and macOS. Raw command-line text is never included.
- Add a "Migrating from Other Caches" guide to the user docs. It shows the workflow changes for
  replacing `actions/setup-java`, `gradle/actions/setup-gradle` or `actions/cache` dependency
  caching with Mammoth, which `setup-gradle` features Mammoth does not replace, and how to keep
  `setup-gradle`'s default of saving the cache only from the default branch.

## 0.8.5

- Add a note to the prepare step's job summary when a `pull_request` or `pull_request_target`
  build runs on a self-hosted runner. Read-only mode stops such builds from saving the shared
  cache, but a persistent runner keeps workspace and build-tool state for later jobs. The note
  links to new security guidance on runner isolation and on Gradle's configuration cache and
  isolated projects.
- Stop registered Gradle daemons in distributed worker post before capturing, garbage-collecting
  and packaging the Gradle user home. Workers without a dependency layer used to skip this step,
  so after a cancelled or failed build they could read and garbage-collect a cache that a busy
  daemon was still writing. When the daemons cannot be stopped, the worker now skips its upload
  with a warning, like a standalone save. The aggregator reports that worker as missing and merges
  the others.

## 0.8.4

- Cache Gradle's `caches/modules-2/resources-*` store, such as `maven-metadata.xml` listings for
  dynamic and snapshot versions, in the `module-support` partition. Its previous
  `caches/resources-*/**` include matched no directory that Gradle creates, so restored dependency
  metadata pointed to missing files and Gradle fetched them again. Only `module-support` starts
  cold once; other partitions keep restoring.

- Cache Gradle's compiled version-catalog accessors (`caches/<version>/dependencies-accessors/`)
  in the new `dependencies-accessors` partition and compiled Scala compiler bridges
  (`caches/<version>/zinc-*/`) in the new `zinc-compiler-bridges` partition. Both capture
  complete directories and select one producer per directory. Existing partitions keep
  restoring; custom partitions whose includes reach these directories start cold once.

## 0.8.3

- Warn in a writable aggregator's prepare step and job summary when a single-writer partition,
  such as Gradle's `dependency-metadata`, has no configured `writer`. The aggregator then
  publishes its own snapshot, which does not pick up workers' updates. The documentation already
  described this warning, but it was not emitted.

- Warn in a writable aggregator's prepare step and job summary when a named single-writer
  `writer` contributed no snapshot, and say whether the previous snapshot is published unchanged
  or the partition stays empty. The documentation already described this warning, but it was
  not emitted.

- Show each job's producer name, cache family and single-writer partition ownership in its
  prepare summary, and a worker's producer name and attempt in its post summary. An aggregator's
  summary also lists the merged workers with their attempts and the listed jobs without an
  artifact. The aggregator warns when artifacts in its cache family match no requested job, and
  notes worker artifacts from other Mammoth cache families. Worker selection is unchanged.
  Summary warnings are now escaped list items.

- Group the action inputs into basic and advanced. Both `action.yml` files list the basic inputs
  first, and advanced input descriptions start with "Advanced:". The configuration reference
  shows the two groups as separate tables. Input names, defaults and behavior are unchanged.

- Name the likely cause when prepare finds files already present in a managed partition: another
  step such as `actions/setup-java` with a `cache` input, `gradle/actions/setup-gradle` or
  `actions/cache`, or a self-hosted runner that kept the home. The error now links to the
  troubleshooting section of the released docs. The check itself is unchanged.

- Show the runner platform, such as `linux/x64`, next to the producer name in every prepare
  summary and in a worker's post summary, so summaries show when one cache family mixes
  platforms. The distributed-jobs guide now names the cases in which sharing across platforms can
  reuse wrong outputs, and no longer claims that worker artifacts record the producer platform.

- Name each cell of a matrix job `<job ID>-<matrix values>` by default, for example `build-21`
  and `build-25`, so matrix workers no longer need `github-job-name`. The new `github-matrix` and
  `github-job-total` inputs default to the cell's matrix and the job's cell count and should be
  left unset. An explicit `github-job-name` still takes precedence, and a job with one cell keeps
  its job ID. **Behavior change:** a matrix job with several cells that has no `github-job-name`
  now uses the derived names. Such a workflow previously worked only when a single cell ran
  Mammoth; update its `dependent-jobs` and `writer` to the cell's derived name, shown in the job
  summary.

- Add the recommended `github-needs` aggregator input. Passing `${{ toJSON(needs) }}` lets the
  aggregator report a missing worker as skipped, failed, cancelled or succeeded without an
  artifact, warn when a job succeeded without uploading, and flag `dependent-jobs` entries that
  match no job in `needs`. Selection and sweep coverage still follow `dependent-jobs`. All
  distributed examples now set it.

- Show the release's commit SHA and tag in the action ref of every documentation snippet of
  released docs, ready to copy. Development docs and the workflows under `examples/` show
  `<release-sha>` instead. A new "Pin a release" section of the getting-started guide explains how
  to get the ref: the commit a release tag points to, not the "Source commit" named in the release
  notes, which lacks the `dist/` bundles.

## 0.8.2

- Package a worker's contribution without checking each directory again after the post capture
  walked it. Each packaged file is still checked on its opened handle before and after its body
  is read.

- Write worker artifacts in the new `worker-tar-v3` format. Control records between two files
  share one archive member, and directories are no longer separate members, so a worker writes
  and an aggregator reads far fewer TAR entries. Worker and aggregator jobs must use this
  release together: an aggregator rejects artifacts in the other format. Base caches are
  unaffected and stay valid.

## 0.8.1

- Download worker artifacts concurrently in the aggregator, up to four at a time, and merge them
  in selection order. After the first failed download no further download starts.

- Do less of Mammoth's own filesystem work in the main and post steps. The native walk observes
  each file once and lists and stats synchronously. Paths that the invocation created in
  its own staging are not re-checked against concurrent changes, following the new filesystem
  trust zones in the threat model. Worker merges stage files with synchronous calls, worker
  acceptance indexes the staging from what it recorded instead of walking it again, and
  disposable trees are retired with synchronous calls.

- Plan an aggregator's worker install from the tree the base install just left instead of walking
  the whole cache root again. Directories restored intact from a trusted base are walked only
  when a worker writes into them.

- Install a single-writer snapshot entry by entry when its partition root is present with the
  same mode: new, changed and stale entries are placed or deleted, and files with the same size,
  mode and mtime millisecond are kept. Worker snapshots are adopted from the installed staging by
  rename instead of being copied.

- Use less CPU and memory for path validation, record encoding, TAR header parsing, partition
  owner lookup and install scratch reads.

- Add filesystem trust zones and fail-safe interruption to the threat model.

## 0.8.0

- Restore and start cold per partition instead of per cache. Each partition now has its own
  compatibility key: its configuration, the hard excludes, and a layout version of each Gradle
  or Maven cache area its includes can reach. A job restores the saved partitions whose key
  matches its own and starts the others cold. Partitions that share Maven coordinate
  directories still restore or start cold together. Changing one `cache-partitions` entry, or a
  future Mammoth release that supports a new Kotlin DSL layout, then colds only the affected
  partitions; dependency caches keep restoring. Each build tool also has its own internal schema
  version. The cache family and generation record formats change (family v2,
  `generation-v4`) together with the schema 10 move below, so caches start cold only once.

- Report every omitted cache file instead of a sample of eight. The warning groups omitted files
  into path patterns with exact counts, and the post step adds an "Omitted cache files" section
  to the job summary with the largest patterns and a link to a prefilled issue form. A collapsed
  log group lists the individual files, up to 10,000.

- Cache the Kotlin DSL incremental-compilation state that Gradle 9.9 and later keep under
  `caches/<version>/kotlin-dsl/ic/<key>/` as complete units (one producer per entry), and the
  content-addressed classpath snapshots under `kotlin-dsl/classpath-snapshots/snapshots/` as
  ordinary files. Gradle 9.9 builds previously reported both as omitted and recomputed them in
  every job: a job that changes a build script can now recompile it incrementally, and every
  job reuses the classpath ABI hashes that key the compiled scripts. Their
  `classpath-snapshots/gc.properties` cleanup marker is excluded. The internal cache schema
  moves to 10, so existing Gradle and Maven caches start cold once.

## 0.7.0

- Cache Gradle Kotlin DSL version-catalog accessor workspaces
  (`caches/<version>/kotlin-dsl/accessors/<key>-VC/`) as complete units, like the `-PS`
  plugin-spec accessors. Builds with a version catalog previously reported these files as
  omitted and regenerated them in every job. Gradle 9 cleanup bookkeeping under
  `kotlin-dsl/accessors/.internal/` and `kotlin-dsl/scripts/.internal/` is now excluded instead
  of being reported as omitted. The internal cache schema moves to 9, so existing Gradle and
  Maven caches start cold once.

- Read the GitHub event payload. The default branch now comes from the repository metadata
  instead of falling back to `main`, so repositories with another default branch get the
  default-branch restore fallback without setting `github-default-branch`. Pull-request jobs
  additionally restore from their base branch, after their own `<n>/merge` lineage and before the
  default branch. A writable pull-request job still publishes only under `<n>/merge`.

## 0.6.1

- Explain producer-name collisions between matrix cells. When an aggregator finds several worker
  artifacts for one producer in the same attempt, or a worker upload is rejected because the run
  already has an artifact with that name, the message now says to give each cell its own
  `github-job-name` and links to the new matrix-jobs section of the released docs. Add the
  `examples/gradle-distributed-matrix.yml` workflow.
- Document the allow-list entries needed in repositories and organizations that allow only
  specified actions, with a pointer for Apache Software Foundation projects, and the resulting
  setup failure in the troubleshooting guide.

## 0.6.0

- Let a distributed aggregator merge the available workers when a job in `dependent-jobs` uploaded
  no artifact, for example because it was skipped or failed before the Mammoth step. Previously the
  whole aggregation failed. The aggregator warns about missing jobs, and a missing job prevents full
  sweep coverage. Pass the full producer list even when some workers are skipped. Set the new
  `allow-missing-dependent-jobs: false` to restore the previous failure.
- Withhold a Gradle worker's sweep evidence when one of its captured builds failed or started
  without recording a result, such as a settings-plugin resolution failure. The worker's changes
  are still published, but it no longer counts towards full sweep coverage, so a sweep is deferred
  to a run in which every listed worker succeeds or to the forced sweep after the grace period. The
  build summary now also lists builds that started but recorded no result.
- Fix config-file values being ignored for inputs that declared a default in `action.yml`.
  Defaults now apply after config-file resolution, so direct inputs, then config-file values,
  then defaults take effect.

## 0.5.1 and earlier

Entries below were released in 0.5.1 or earlier versions. See the release notes of each version
for details.

- Enable the Gradle dependency layer by default. Set `dependency-cache-layer: false` across
  cooperating jobs to keep the ordinary cache family and its timestamp GC policy.
- Let Gradle select among the metadata layouts in the read-only dependency seed, removing the
  exact Gradle 9.6.1 requirement.

- Switch Gradle and Maven to partition v2 and generation v3, with an appended
  nullable generation slot reserved for future sweeps. Local handoffs use v4;
  worker TAR remains v2. Upgrade cooperating jobs together; older families start cold.
- Split Gradle dependency artifacts (`modules-2/files-2.1`) from writable JAR and
  resource support. Keep all `modules-2/metadata-*` snapshots under their existing
  designated writer. Retired `modules` overrides require explicit migration.
- Add opt-in Gradle dependency layers for qualified 9.6.1 wrapper workers. Owned
  seeds stay outside writable capture and retire after registered consumers stop.
  Publishers retain eligible partitions; sweeps and Maven layering are deferred.
  Add a seed-path output and optional environment export, with ordinary fallback
  for unsupported or incomplete cohorts. Main-branch CI qualifies warm writable
  workers on Linux, Windows and macOS.
- Publish changed native partition objects before the immutable generation.
  Reuse exact refs for unaffected partitions, including when only lineage
  metadata changes. Base change detection uses filesystem metadata and can
  miss byte rewrites that preserve it. Incoming worker bodies and complete
  units still receive strict validation.
- Use dedicated cache roots and an exclusive prepare/post window. Gradle writable
  publication verifies consumer quiescence. Transfers require source return
  after SDK settlement in the owning operation. Interrupted owners are rejected.
  Failed worker uploads may retain immutable packages at reported paths.
- Configure `cache-max-directory-entries` for either Action. It defaults to
  `100000` direct entries per managed directory. The working-memory bounds
  remain independent and the Action log identifies the phase and directory.
- Preserve complete Gradle Groovy, Kotlin and transform workspaces and
  designated dependency-metadata snapshots. Use per-entry selection for
  eligible Gradle task-cache archives. Maven retains origin markers and supports
  opt-in complete-directory selection alongside the strict default.
- Share compatible cache families across Java versions, operating systems
  and architectures. Build tools still determine reuse, and native permissions
  depend on the restoring host. Use `cache-key-prefix` to separate incompatible
  workloads deliberately.
- Worker artifact retention is configurable with `worker-artifact-retention-days`
  from 1 to 400, defaulting to 7. Backend retention and workflow lifetime
  determine actual availability. Successful aggregation retains worker artifacts.
- Use post-prepare timestamp and activity evidence for GC. Read-only post skips
  activity capture and publication.

- Rename verified Gradle wrapper metadata to `gradle-wrapper-<version>.jar.sha256`
  and `gradle-wrapper-<version>.jar.asc`. The checksum filename lets custom launchers
  retain Mammoth's verified wrapper JAR. Scripts consuming the previous
  `gradle-wrapper-<version>.sha256` or `gradle-wrapper-<version>.asc` files must use
  the new names. Provisioning no longer writes the previous names; existing files
  at those paths are left in place.
