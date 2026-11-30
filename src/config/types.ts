/*
 * Copyright 2026 The Buildish Authors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * Raw and normalized action configuration types and the enumerations behind them.
 *
 * Flow: `inputs.ts` reads raw strings (`Raw*ActionInputs`) through the public contract,
 * `normalize.ts` and the build-tool `config.ts` modules validate them into
 * `Normalized*Config`, which is the only configuration shape phases consume.
 */

import type { readFile, realpath } from 'node:fs/promises';

import type { CiJobContext } from '../ci';

/**
 * Execution phase of the action — `prepare` runs at the start of the job, `finalize` at the end.
 */
export type CoreExecutionPhase = 'prepare' | 'finalize';

/**
 * Supported execution personalities for the action.
 *
 * These values intentionally mirror the flat string inputs exposed from the current
 * GitHub action descriptor so parsing can stay simple and explicit.
 */
export const JOB_MODES = [
  'standalone',
  'distributed-worker',
  'distributed-aggregator',
  'prepare-only',
] as const;
/**
 * Normalized job-mode value.
 *
 * Valid values are:
 * - `standalone`: single-job execution
 * - `distributed-worker`: worker job that contributes build outputs but does not save a shared base cache
 * - `distributed-aggregator`: coordinating job that can aggregate results from dependent jobs
 * - `prepare-only`: planning job that only reports whether dependency GC is due
 *   (`dependency-gc-due`); it restores nothing and its post step is a no-op
 */
export type JobMode = (typeof JOB_MODES)[number];

/**
 * Internal base-cache identity schema per build tool. Bump a tool's version whenever its global
 * compatibility semantics change; a layout change of one cache surface bumps only that
 * surface's `layoutVersion` (`src/cache/unit-surfaces.ts`).
 *
 * A bump starts every base cache cold: drop the frozen `worker` field from the family
 * projection then (`STREAMING_PROFILES` in `src/cache/streaming/codec/profiles.ts`).
 */
export const CACHE_SCHEMA_VERSIONS = { gradle: 10, maven: 10 } as const;

/** Default for `cache-max-directory-entries`; bounds entries read from one managed directory. */
export const DEFAULT_MAX_DIRECTORY_ENTRIES = 100_000;
/** Gradle default for `dependency-cache-layer`; Maven always normalizes it to `false`. */
export const DEFAULT_GRADLE_DEPENDENCY_CACHE_LAYER = 'true';

/**
 * How wrapper property files should be selected after input normalization.
 */
export const WRAPPER_SELECTION_MODES = ['default', 'all', 'explicit'] as const;
/**
 * Normalized wrapper-discovery strategy.
 *
 * Valid values are:
 * - `default`: only the default wrapper properties path is targeted
 * - `all`: all matching wrapper properties files under the configured glob are targeted
 * - `explicit`: only explicitly listed wrapper properties files are targeted
 */
export type WrapperSelectionMode = (typeof WRAPPER_SELECTION_MODES)[number];

/**
 * Supported restore-time cleanup policies.
 *
 * - `none`: never delete managed cache content during restore
 * - `prune-managed`: on a cache hit, delete the currently active managed files and then restore the
 *   matched base cache again so the managed partition space reflects only the restored cache content
 */
export const RESTORE_CLEANUP_MODES = ['none', 'prune-managed'] as const;
/** Union of valid restore-time cleanup policy strings derived from {@link RESTORE_CLEANUP_MODES}. */
export type RestoreCleanupMode = (typeof RESTORE_CLEANUP_MODES)[number];

/**
 * Supported best-effort cache garbage-collection policies.
 *
 * - `off`: never delete managed cache content based on timestamps
 * - `timestamp`: delete managed files whose access and modification timestamps are both older than
 *   the configured cutoff
 */
export const CACHE_GC_MODES = ['off', 'timestamp'] as const;
/** Union of valid cache garbage-collection policy strings derived from {@link CACHE_GC_MODES}. */
export type CacheGcMode = (typeof CACHE_GC_MODES)[number];

/**
 * Who may publish a partition: every producer's contribution is merged (`aggregate`), or
 * only the configured `writer` job replaces it (`single-writer`).
 */
export type PartitionPublication = 'aggregate' | 'single-writer';

/** How an aggregator resolves differing worker contributions for one partition. */
export type PartitionConflictHandling =
  'default' | 'choose-worker-directory' | 'choose-worker-entry';

/**
 * Normalized user-supplied cache partition override or custom partition definition.
 *
 * Partition IDs that match a built-in partition override that built-in's include/exclude lists.
 * New IDs create custom partitions appended after the built-ins in declaration order.
 */
export interface ConfiguredCachePartitionInput {
  /** Disposable regular-file globs; [] disables preset purging. Relative to the cache root. */
  readonly purgeableGlobs?: readonly string[];
  /** Whether this partition is eligible for a read-only dependency seed. */
  readonly readOnlyLayer?: boolean;
  /** Omission inherits the preset; default keeps existing conflict behavior. */
  readonly conflictHandling?: PartitionConflictHandling;
  /** Stable machine-readable partition identifier. */
  readonly id: string;
  /** Include globs for this partition, relative to the build tool's cache root. */
  readonly includes?: readonly string[];
  /** Exclude globs for this partition, relative to the build tool's cache root. */
  readonly excludes?: readonly string[];
  /** Omitted values inherit the built-in policy, or aggregation for custom partitions. */
  readonly publication?: PartitionPublication;
  /** Distributed producer allowed to replace this partition; standalone owns its own snapshot. */
  readonly writer?: string;
}

/**
 * Shared raw string inputs read directly from the CI platform input API.
 *
 * This shape intentionally preserves the stringly-typed external contract before the
 * normalization layer applies defaults, validation, and derived values.
 * Tool-specific raw inputs extend this via {@link RawGradleActionInputs} or
 * {@link RawMavenActionInputs}.
 */
export interface RawSharedActionInputs {
  /** Raw optional workspace-relative config file path. Empty string means no file-backed config. */
  readonly configFile: string;
  /** Raw `base-directory` input. Empty string means the repository root and later defaults to `.`. */
  readonly baseDirectory: string;
  /** Raw `cache-enabled` input. Empty string later defaults to `'true'`. */
  readonly cacheEnabled: string;
  /** Raw `overlay-fs` input. Empty string later defaults to `'true'`. */
  readonly overlayFs: string;
  /** Gradle-only opt-in; absent on the Maven public input surface. */
  readonly dependencyCacheLayer?: string;
  /** Raw `export-layer-environment` input. Empty string later defaults to `'true'`. */
  readonly exportLayerEnvironment?: string;
  /**
   * Raw `read-only` input.
   *
   * Empty string means “use the event-based default” during normalization.
   */
  readonly readOnly: string;
  /** Raw `job-mode` input. Empty string later defaults to `'standalone'`. */
  readonly jobMode: string;
  /** Raw comma/newline-separated `dependent-jobs` input. Empty string later defaults to none. */
  readonly dependentJobs: string;
  /** Raw worker artifact retention in days. Empty string later defaults to `'7'`. */
  readonly workerArtifactRetentionDays: string;
  /** Raw `allow-duplicate-dependent-delta-paths` input. Empty string later defaults to `'false'`. */
  readonly allowDuplicateDependentDeltaPaths: string;
  /** Raw `allow-missing-dependent-jobs` input. Empty string later defaults to `'true'`. */
  readonly allowMissingDependentJobs: string;
  /** Raw `cache-key-prefix` input. Empty string uses the shared default namespace prefix. */
  readonly cacheKeyPrefix: string;
  /** Raw JSON array of built-in partition overrides and custom partition definitions. */
  readonly cachePartitions: string;
  /** Raw `cache-max-directory-entries`. Empty string uses {@link DEFAULT_MAX_DIRECTORY_ENTRIES}. */
  readonly cacheMaxDirectoryEntries: string;
  /** Raw `cleanup-enabled` input. Empty string later defaults to `'true'`. */
  readonly cleanupEnabled: string;
  /** Raw restore cleanup mode. Empty string later defaults to `'none'`. */
  readonly restoreCleanupMode: string;
  /** Raw cache GC mode. Empty string later defaults to `'timestamp'`. */
  readonly cacheGcMode: string;
  /** Raw cache GC age threshold in days. Empty string later defaults to `'14'`. */
  readonly cacheGcOlderThanDays: string;
  /** Raw periodic GC interval in days. Empty string defaults to `'3'`. */
  readonly dependencyGcIntervalDays: string;
  /** Raw force grace in days or `'off'`. Empty string defaults to `'1'`. */
  readonly dependencyGcForceGraceDays: string;
}

/**
 * Raw Gradle-specific action inputs, extending the shared inputs with Gradle-only fields.
 */
export interface RawGradleActionInputs extends RawSharedActionInputs {
  /** Raw `process-all-wrapper-files` input. Empty string later defaults to `'false'`. */
  readonly processAllWrapperFiles: string;
  /**
   * Raw `wrapper-properties-glob` input.
   *
   * Empty string later defaults to the standard recursive Gradle wrapper properties glob.
   */
  readonly wrapperPropertiesGlob: string;
  /** Raw comma/newline-separated explicit wrapper properties paths. Empty string later defaults to none. */
  readonly wrapperPropertiesFiles: string;
  /** Raw `gradle-user-home` input. Empty string later defaults to the supported runner default. */
  readonly gradleUserHome: string;
  /** Raw `setup-java` input. Empty string later defaults to `'false'`; `true` is currently rejected. */
  readonly setupJava: string;
}

/**
 * Raw Maven-specific action inputs, extending the shared inputs with Maven-only fields.
 */
export interface RawMavenActionInputs extends RawSharedActionInputs {
  /**
   * Raw `maven-user-home` input.
   *
   * Empty string later defaults to `${user.home}/.m2`.
   */
  readonly mavenUserHome: string;
}

/**
 * Shared validated action configuration consumed by the phase logic and cache layer.
 *
 * Fields here are common to every build-tool adapter.  Tool-specific fields live in the
 * {@link NormalizedGradleConfig} and {@link NormalizedMavenConfig} subtypes.
 *
 * By the time a value reaches this structure it should already be safe to consume by later
 * modules without repeating CI platform input-parsing logic.
 */
export interface NormalizedActionConfig {
  /**
   * Current action phase.
   *
   * Valid values are `prepare` and `finalize`; provided by bootstrap rather than user input.
   */
  readonly phase: CoreExecutionPhase;
  /**
   * Normalized repository-relative base directory.
   *
   * Defaults to `.` and must not escape the workspace.
   */
  readonly baseDirectory: string;
  /** Whether cache restore/save logic is enabled. Defaults to `true`. */
  readonly cacheEnabled: boolean;
  /** Whether eligible cache operations may use OverlayFS. Defaults to `true`. */
  readonly overlayFs: boolean;
  /**
   * Whether this job participates in the Gradle read-only dependency seed. It is part of the
   * cache family identity, so all cooperating jobs must agree. Always `false` for Maven.
   */
  readonly dependencyCacheLayer: boolean;
  /** Whether prepare exports `GRADLE_RO_DEP_CACHE` for later steps when a seed is active. */
  readonly exportLayerEnvironment: boolean;
  /**
   * Whether writes such as cache save are forbidden.
   *
   * Defaults to `true` for pull-request events and `false` otherwise unless explicitly provided.
   */
  readonly readOnly: boolean;
  /** Normalized job mode. Defaults to `standalone`. */
  readonly jobMode: JobMode;
  /**
   * Validated dependent job names.
   *
   * Defaults to an empty list and may only be non-empty for distributed job modes.
   */
  readonly dependentJobs: readonly string[];
  /** Requested worker artifact retention in whole days (1–400). Defaults to 7; backend limits apply. */
  readonly workerArtifactRetentionDays: number;
  /**
   * Whether aggregators may resolve non-identical overlapping dependent delta paths by choosing the
   * newest-mtime entry instead of failing.
   *
   * Defaults to `false`. Exact same-content/same-mode overlaps still merge timestamp metadata even
   * when this flag is disabled.
   */
  readonly allowDuplicateDependentDeltaPaths: boolean;
  /**
   * Whether a distributed aggregator proceeds when a dependent job uploaded no artifact.
   *
   * Defaults to `true`. A missing job still counts against full sweep coverage.
   */
  readonly allowMissingDependentJobs: boolean;
  /**
   * Stable cache-key prefix.
   *
   * Defaults to `buildish-mammoth-cache-` and must match the repository's prefix validation rules.
   */
  readonly cacheKeyPrefix: string;
  /**
   * Normalized built-in partition overrides and custom partition definitions.
   *
   * Defaults to an empty list, which means only the built-in partition defaults are used.
   */
  readonly cachePartitions: readonly ConfiguredCachePartitionInput[];
  /**
   * Internal cache schema version per build tool.
   *
   * Currently fixed by the implementation, not by user input.
   */
  readonly cacheSchemaVersions: Readonly<Record<'gradle' | 'maven', number>>;
  /** Maximum direct entries per enumerated managed directory. */
  readonly cacheMaxDirectoryEntries: number;
  /** Whether post-build cleanup behavior is enabled. Defaults to `true`. */
  readonly cleanupEnabled: boolean;
  /** Restore-time cleanup mode applied before the build starts. Defaults to `none`. */
  readonly restoreCleanupMode: RestoreCleanupMode;
  /** Best-effort cache garbage-collection mode applied before finalize saves the base cache. */
  readonly cacheGcMode: CacheGcMode;
  /** Age threshold in days for timestamp-based cache garbage collection. */
  readonly cacheGcOlderThanDays: number;
  /** Time between completed sweeps in milliseconds. Defaults to three days. */
  readonly dependencyGcIntervalMs: number;
  /** Additional time before forcing in milliseconds. Defaults to one day. Null disables forcing. */
  readonly dependencyGcForceGraceMs: number | null;
}

/**
 * Gradle-specific validated configuration, extending the shared config with Gradle-only fields.
 */
export interface NormalizedGradleConfig extends NormalizedActionConfig {
  /** Wrapper discovery strategy derived from the wrapper-related inputs. */
  readonly wrapperSelectionMode: WrapperSelectionMode;
  /**
   * Repository-relative glob used when wrapper discovery mode needs pattern matching.
   *
   * Defaults to the standard recursive Gradle wrapper properties glob, resolved underneath
   * `baseDirectory`.
   */
  readonly wrapperPropertiesGlob: string;
  /**
   * Repository-relative default wrapper properties file.
   *
   * Defaults to `gradle/wrapper/gradle-wrapper.properties`, resolved underneath `baseDirectory`.
   */
  readonly defaultWrapperPropertiesFile: string;
  /**
   * Explicit repository-relative wrapper properties files.
   *
   * Defaults to an empty list and is populated only when the wrapper selection mode is `explicit`.
   */
  readonly wrapperPropertiesFiles: readonly string[];
  /**
   * Absolute path to the Gradle user home.
   *
   * Defaults to `$GRADLE_USER_HOME` when set, otherwise `${home}/.gradle`; v1 rejects arbitrary
   * custom locations outside that supported default.
   */
  readonly gradleUserHome: string;
}

/**
 * Maven-specific validated configuration, extending the shared config with Maven-only fields.
 */
export interface NormalizedMavenConfig extends NormalizedActionConfig {
  /**
   * Absolute path to the Maven user home (the `.m2` directory).
   *
   * Defaults to `${user.home}/.m2`. May be overridden via the `maven-user-home` action input or the
   * `MAVEN_USER_HOME` environment variable.
   */
  readonly mavenUserHome: string;
}

// ---------------------------------------------------------------------------
// Config normalizer contracts
// ---------------------------------------------------------------------------

/**
 * Minimal abstraction over the GitHub Actions input API.
 *
 * Tests use this interface to provide deterministic input values without pulling in the
 * real `@actions/core` implementation.
 */
export interface InputProvider {
  /**
   * Reads a named action input.
   *
   * @param name GitHub Actions input name such as `cache-enabled` or `job-mode`.
   * @param options Optional read behavior passed through to the provider.
   * @param options.required When `true`, the provider may throw if the input is absent.
   * @param options.trimWhitespace When `true`, surrounding whitespace is removed before returning.
   * @returns Raw string input value; missing optional inputs are returned as an empty string.
   */
  getInput(name: string, options?: { required?: boolean; trimWhitespace?: boolean }): string;
}

/**
 * Extra state required to turn raw user inputs into normalized runtime configuration.
 *
 * Shared by {@link normalizeGradleActionConfig} and {@link normalizeMavenActionConfig}.
 */
export interface NormalizeActionConfigOptions {
  /** Action phase being normalized (`prepare` or `finalize`). */
  readonly phase: CoreExecutionPhase;
  /** Provider-neutral CI context used for event-dependent defaults. */
  readonly ciContext: CiJobContext;
  /**
   * Optional environment override used for build-tool-specific path resolution.
   *
   * Defaults to `process.env`-equivalent runtime state when omitted.
   */
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Options for loading file-backed action configuration.
 */
export interface ResolveActionInputsFromConfigFileOptions {
  /** Repository workspace root used to resolve the optional `config-file` input. */
  readonly workspace: string;
  /** Optional file-reader override for focused tests. */
  readonly readFileImpl?: typeof readFile;
  /** Optional realpath override for focused tests. */
  readonly realpathImpl?: typeof realpath;
}
