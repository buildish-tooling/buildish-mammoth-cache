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
 * Gradle `BuildToolAdapter`: Gradle user home as cache root, built-in partitions and hard
 * excludes (see `docs/architecture/gradle-cache-internals.md`), wrapper JAR provisioning and
 * the build-result capture init script.
 */

import type { CiJobContext } from '../../ci';
import type { NormalizedGradleConfig } from '../../config/types';
import type {
  BuildToolAdapter,
  BuildToolProvisioning,
  BuiltInCachePartitionPreset,
  ProvisionOptions,
} from '../types';
import { installGradleBuildResultCapture } from './build-results';
import { INIT_SCRIPT_FILE_NAME, SERVICE_PLUGIN_FILE_NAME } from './build-result-capture-scripts';
import { provisionWrapperJars, type WrapperProvisionOptions } from './wrapper/download';
import { validateTargetWrapperProperties } from './wrapper/static-validation';

/**
 * Hard-exclude globs applied unconditionally across every Gradle cache partition.
 *
 * These paths are machine-specific, process-local, or security-sensitive and must
 * never be restored on a different runner.
 */
const GRADLE_HARD_CACHE_EXCLUDE_GLOBS: readonly string[] = [
  `init.d/${INIT_SCRIPT_FILE_NAME}`,
  `init.d/${SERVICE_PLUGIN_FILE_NAME}`,
  '**/.buildish-mammoth-cache/**',
  'caches/*/cc-keystore', // Configuration cache encryption key — security critical
  'caches/journal-1/**', // File-system access journal: not portable across runners
  '**/*.lock', // Lock files: invalid when restored on a different PID/host
  'caches/modules-*/**/gc.properties', // Gradle's local dependency-cache cleanup markers
];

/**
 * Built-in Gradle cache partition presets in stable resolution order.
 *
 * This order is user-visible: active built-ins are emitted first and custom partitions are
 * appended afterward. Each partition's row contributes to its compatibility key.
 * All globs are relative to `GRADLE_USER_HOME`.
 */
const GRADLE_BUILT_IN_CACHE_PARTITION_PRESETS: readonly BuiltInCachePartitionPreset[] = [
  {
    id: 'dependency-artifacts',
    purgeableGlobs: ['caches/modules-2/modules-2.lock'],
    readOnlyLayer: true,
    displayName: 'Dependency artifacts',
    description: 'Downloaded dependency artifacts in Gradle’s supported read-only cache layout.',
    defaultEnabled: true,
    relativeIncludeGlobs: ['caches/modules-2/files-2.1/**'],
    relativeExcludeGlobs: [],
  },
  {
    id: 'module-support',
    purgeableGlobs: ['caches/jars-9/jars-9.lock', 'caches/jars-9/*/*.lock'],
    displayName: 'Module support caches',
    description: 'Instrumented build-logic jars and resources fetched by URL.',
    defaultEnabled: true,
    relativeIncludeGlobs: ['caches/jars-*/**', 'caches/modules-2/resources-*/**'],
    relativeExcludeGlobs: [],
  },
  {
    id: 'dependency-metadata',
    purgeableGlobs: ['caches/modules-2/modules-2.lock'],
    readOnlyLayer: true,
    displayName: 'Dependency metadata',
    description: 'Complete dependency-resolution metadata snapshots from a single writer.',
    defaultEnabled: true,
    publication: 'single-writer',
    relativeIncludeGlobs: ['caches/modules-2/metadata-*/**'],
    relativeExcludeGlobs: [],
  },
  {
    id: 'transforms-metadata',
    purgeableGlobs: ['caches/*/transforms/*/*.lock'],
    conflictHandling: 'choose-worker-directory',
    displayName: 'Transforms and metadata',
    description: 'Complete artifact-transform workspaces selected from one worker per workspace.',
    defaultEnabled: true,
    relativeIncludeGlobs: ['caches/transforms-*/**', 'caches/*/transforms/**'],
    relativeExcludeGlobs: [
      'caches/transforms-*/gc.properties',
      'caches/transforms-*/.internal/**',
      'caches/*/transforms/.internal/**',
    ],
  },
  {
    id: 'kotlin-dsl',
    purgeableGlobs: [
      'caches/*/generated-gradle-jars/generated-gradle-jars.lock',
      'caches/*/kotlin-dsl/scripts/*/*.lock',
      'caches/*/kotlin-dsl/accessors/*/*.lock',
    ],
    conflictHandling: 'choose-worker-directory',
    displayName: 'Kotlin DSL caches',
    description:
      'Compiled Kotlin DSL scripts, their incremental-compilation state and generated Gradle API jars.',
    defaultEnabled: true,
    relativeIncludeGlobs: [
      'caches/*/kotlin-dsl/**',
      'caches/*/scripts/**',
      'caches/*/generated-gradle-jars/**',
    ],
    // Gradle 9 cleanup bookkeeping (locks, `gc/<key>/soft.deleted`, `gc.properties`); host-local.
    relativeExcludeGlobs: [
      'caches/*/kotlin-dsl/*/.internal/**',
      'caches/*/kotlin-dsl/classpath-snapshots/gc.properties',
    ],
  },
  {
    id: 'groovy-dsl',
    purgeableGlobs: ['caches/*/groovy-dsl/*/*.lock'],
    displayName: 'Groovy DSL caches',
    description:
      'Complete compiled Groovy script workspaces selected from one worker per workspace.',
    defaultEnabled: true,
    conflictHandling: 'choose-worker-directory',
    relativeIncludeGlobs: ['caches/*/groovy-dsl/**'],
    relativeExcludeGlobs: [
      'caches/*/groovy-dsl/.internal/**',
      'caches/*/groovy-dsl/*-*/**',
      'caches/*/groovy-dsl/**/gc.properties',
    ],
  },
  {
    id: 'dependencies-accessors',
    displayName: 'Version catalog accessors',
    description:
      'Complete compiled version-catalog accessor workspaces selected from one worker per workspace.',
    defaultEnabled: true,
    conflictHandling: 'choose-worker-directory',
    relativeIncludeGlobs: ['caches/*/dependencies-accessors/**'],
    // Cleanup bookkeeping: Gradle 9 fine-grained `.internal/`, Gradle 8 top-level `gc.properties`.
    relativeExcludeGlobs: [
      'caches/*/dependencies-accessors/.internal/**',
      'caches/*/dependencies-accessors/gc.properties',
    ],
  },
  {
    id: 'zinc-compiler-bridges',
    displayName: 'Scala compiler bridges',
    description: 'Compiled Zinc compiler bridges selected from one worker per Zinc/Scala/Java key.',
    defaultEnabled: true,
    conflictHandling: 'choose-worker-directory',
    relativeIncludeGlobs: ['caches/*/zinc-*/**'],
    relativeExcludeGlobs: [],
  },
  {
    id: 'build-cache',
    purgeableGlobs: ['caches/build-cache-1/build-cache-1.lock'],
    conflictHandling: 'choose-worker-entry',
    displayName: 'Local build cache',
    description: 'Reusable local task output cache entries maintained by Gradle.',
    defaultEnabled: true,
    relativeIncludeGlobs: ['caches/build-cache-*/**'],
    relativeExcludeGlobs: [],
  },
  {
    id: 'wrapper-dists',
    displayName: 'Wrapper distributions',
    description:
      'Wrapper-downloaded Gradle distributions stored under the supported wrapper layout.',
    defaultEnabled: true,
    relativeIncludeGlobs: ['wrapper/dists/**'],
    // The wrapper's download lock (`<distribution>.zip.lck`); recreated by every wrapper run.
    relativeExcludeGlobs: ['wrapper/dists/*/*/*.lck'],
  },
];

/**
 * Options for the {@link GradleBuildToolAdapter} constructor.
 *
 * All fields are optional overrides used primarily in tests to avoid real network calls
 * and GnuPG invocations.
 */
export interface GradleAdapterOptions {
  /**
   * Optional HTTP fetch implementation override passed to the wrapper downloader.
   *
   * Defaults to the runtime global `fetch`.
   */
  readonly fetchImpl?: WrapperProvisionOptions['fetchImpl'];
  /**
   * Optional detached-signature verifier override for focused wrapper tests.
   *
   * Defaults to the pinned Gradle signing-key verifier.
   */
  readonly verifyWrapperSignature?: WrapperProvisionOptions['verifyWrapperSignature'];
}

/**
 * {@link BuildToolAdapter} implementation for Gradle.
 *
 * Encapsulates Gradle-specific cache partition presets, hard excludes, wrapper JAR
 * provisioning with SHA-256 and PGP signature verification, init-script injection for
 * per-invocation build-result capture.
 */
export class GradleBuildToolAdapter implements BuildToolAdapter {
  readonly #config: NormalizedGradleConfig;
  readonly #options: GradleAdapterOptions;

  constructor(config: NormalizedGradleConfig, options: GradleAdapterOptions = {}) {
    this.#config = config;
    this.#options = options;
  }

  getBuildToolId(): 'gradle' {
    return 'gradle';
  }

  getCacheRoot(): string {
    return this.#config.gradleUserHome;
  }

  getBuiltInPartitionPresets(): readonly BuiltInCachePartitionPreset[] {
    return GRADLE_BUILT_IN_CACHE_PARTITION_PRESETS;
  }

  getHardCacheExcludeGlobs(): readonly string[] {
    return GRADLE_HARD_CACHE_EXCLUDE_GLOBS;
  }

  async provision(options: ProvisionOptions): Promise<BuildToolProvisioning> {
    const validatedWrappers = await validateTargetWrapperProperties(
      this.#config,
      options.workspace,
    );
    const provisionedWrappers = await provisionWrapperJars(validatedWrappers, {
      fetchImpl: this.#options.fetchImpl,
      httpHeadersByHost: options.httpHeadersByHost,
      logRetry: options.logRetry,
      verifyWrapperSignature: this.#options.verifyWrapperSignature,
    });

    const gradleVersions = [
      ...new Set(provisionedWrappers.map((wrapper) => wrapper.wrapperSourceVersion)),
    ].sort();
    const downloadedCount = provisionedWrappers.filter((w) => w.wasDownloaded).length;
    const reusedCount = provisionedWrappers.length - downloadedCount;

    return {
      items: provisionedWrappers.map((wrapper) => ({
        label: wrapper.relativePath,
        version: wrapper.wrapperSourceVersion,
        wasDownloaded: wrapper.wasDownloaded,
      })),
      warnings: [],
      additionalOutputs: {
        'wrapper-count': String(provisionedWrappers.length),
        'gradle-versions': gradleVersions.join(','),
        'wrapper-downloaded-count': String(downloadedCount),
        'wrapper-reused-count': String(reusedCount),
      },
    };
  }

  async installBuildHooks(context: CiJobContext): Promise<void> {
    await installGradleBuildResultCapture(this.#config.gradleUserHome, context);
  }
}
