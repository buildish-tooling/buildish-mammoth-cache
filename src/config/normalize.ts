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
 * Shared normalization for raw action inputs used by every build-tool adapter.
 *
 * Empty raw strings mean "not set" and receive the defaults below. Those literals must match
 * `runtimeDefault` in `public-contract.ts`, which is what the published docs state.
 */

import {
  parseBooleanInput,
  parseEnumInput,
  parseListInput,
  validateNamedValue,
} from '../util/action-input';
import { resolveReadOnlyInput } from './input-provenance';
import { normalizeRelativePath, parseCachePartitionsInput, validateCacheKeyPrefix } from './shared';
import {
  CACHE_GC_MODES,
  CACHE_SCHEMA_VERSIONS,
  DEFAULT_MAX_DIRECTORY_ENTRIES,
  JOB_MODES,
  RESTORE_CLEANUP_MODES,
  type NormalizedActionConfig,
  type NormalizeActionConfigOptions,
  type RawSharedActionInputs,
} from './types';

/**
 * Validates shared raw inputs and returns the provider-neutral runtime configuration.
 *
 * @param dependencyCacheLayerDefault - Tool-specific default for `dependency-cache-layer`
 *   (Gradle passes `'true'`; Maven has no such input and keeps `'false'`).
 * @throws {Error} On the first invalid input, naming the public input.
 */
export function normalizeSharedActionConfig(
  rawInputs: RawSharedActionInputs,
  options: NormalizeActionConfigOptions,
  dependencyCacheLayerDefault = 'false',
): NormalizedActionConfig {
  const jobMode = parseEnumInput(rawInputs.jobMode || 'standalone', JOB_MODES, 'job-mode');
  const dependentJobs = parseListInput(rawInputs.dependentJobs).map((jobName) =>
    validateNamedValue(jobName, 'dependent-jobs'),
  );
  if (dependentJobs.length > 0 && jobMode === 'standalone') {
    throw new Error('dependent-jobs can only be used with distributed job modes.');
  }
  const forceGrace = rawInputs.dependencyGcForceGraceDays || '1';

  return {
    phase: options.phase,
    baseDirectory: normalizeRelativePath(rawInputs.baseDirectory || '.', 'base-directory'),
    cacheEnabled: parseBooleanInput(rawInputs.cacheEnabled || 'true', 'cache-enabled'),
    overlayFs: parseBooleanInput(rawInputs.overlayFs || 'true', 'overlay-fs'),
    dependencyCacheLayer: parseBooleanInput(
      rawInputs.dependencyCacheLayer || dependencyCacheLayerDefault,
      'dependency-cache-layer',
    ),
    exportLayerEnvironment: parseBooleanInput(
      rawInputs.exportLayerEnvironment || 'true',
      'export-layer-environment',
    ),
    readOnly: resolveReadOnlyInput(rawInputs, rawInputs.readOnly, options.ciContext),
    jobMode,
    dependentJobs,
    workerArtifactRetentionDays: parseWorkerArtifactRetentionDays(
      rawInputs.workerArtifactRetentionDays || '7',
    ),
    allowDuplicateDependentDeltaPaths: parseBooleanInput(
      rawInputs.allowDuplicateDependentDeltaPaths || 'false',
      'allow-duplicate-dependent-delta-paths',
    ),
    allowMissingDependentJobs: parseBooleanInput(
      rawInputs.allowMissingDependentJobs || 'true',
      'allow-missing-dependent-jobs',
    ),
    cacheKeyPrefix: validateCacheKeyPrefix(rawInputs.cacheKeyPrefix || 'buildish-mammoth-cache-'),
    cachePartitions: parseCachePartitionsInput(rawInputs.cachePartitions),
    cacheSchemaVersions: CACHE_SCHEMA_VERSIONS,
    cacheMaxDirectoryEntries: parseDirectoryEntryLimit(rawInputs.cacheMaxDirectoryEntries),
    cleanupEnabled: parseBooleanInput(rawInputs.cleanupEnabled || 'true', 'cleanup-enabled'),
    restoreCleanupMode: parseEnumInput(
      rawInputs.restoreCleanupMode || 'none',
      RESTORE_CLEANUP_MODES,
      'restore-cleanup-mode',
    ),
    cacheGcMode: parseEnumInput(
      rawInputs.cacheGcMode || 'timestamp',
      CACHE_GC_MODES,
      'cache-gc-mode',
    ),
    cacheGcOlderThanDays: parseCacheGcOlderThanDays(rawInputs.cacheGcOlderThanDays || '14'),
    dependencyGcIntervalMs: parseGcDays(
      rawInputs.dependencyGcIntervalDays || '3',
      'dependency-gc-interval-days',
      1,
    ),
    dependencyGcForceGraceMs:
      forceGrace === 'off' ? null : parseGcDays(forceGrace, 'dependency-gc-force-grace-days', 0),
  };
}

/** Converts fractional days to whole milliseconds, rounding up; rejects values below `minimumMs`. */
function parseGcDays(input: string, name: string, minimumMs: number): number {
  const days = Number(input);
  const milliseconds = Math.ceil(days * 86400000);
  if (
    !input.trim() ||
    days < 0 ||
    !Number.isSafeInteger(milliseconds) ||
    milliseconds < minimumMs
  ) {
    throw new Error(
      `${name} must specify ${minimumMs ? 'a positive' : 'a nonnegative'} duration in days.`,
    );
  }
  return milliseconds;
}

function parseDirectoryEntryLimit(input: string): number {
  const text = input.trim();
  if (!text) {
    return DEFAULT_MAX_DIRECTORY_ENTRIES;
  }
  const limit = Number(text);
  if (!/^[0-9]+$/u.test(text) || !Number.isSafeInteger(limit) || limit < 1) {
    throw new Error('cache-max-directory-entries must be a positive safe integer.');
  }
  return limit;
}

function parseWorkerArtifactRetentionDays(input: string): number {
  const trimmed = input.trim();
  const value = Number(trimmed);
  if (!/^[0-9]+$/u.test(trimmed) || !Number.isInteger(value) || value < 1 || value > 400) {
    throw new Error('worker-artifact-retention-days must be a whole number between 1 and 400.');
  }
  return value;
}

function parseCacheGcOlderThanDays(input: string): number {
  const value = Number(input.trim());
  if (!Number.isFinite(value) || value < 2) {
    throw new Error('cache-gc-older-than-days must be a number greater than or equal to 2.');
  }
  return value;
}
