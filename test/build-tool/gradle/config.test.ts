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

import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  normalizeGradleActionConfig as normalizeActionConfig,
  readGradleActionInputs as readActionInputs,
  resolveGradleActionInputsFromConfigFile as resolveActionInputsFromConfigFile,
  type InputProvider,
} from '../../../src/build-tool/gradle/config';
import type { CiJobContext } from '../../../src/ci/types';

const baseCiContext: CiJobContext = {
  eventName: 'push',
  resolvedRefName: 'main',
  safeRefName: 'main',
  baseRefName: null,
  runnerOs: 'linux',
  runnerArch: 'x64',
  defaultBranch: 'main',
  isPullRequest: false,
  repository: 'buildish-tooling/buildish',
  workflowName: 'CI',
  jobName: 'check',
  runId: 123,
  runAttempt: 1,
  sourceRevision: null,
  tempDirectory: null,
  workspace: '/workspace',
  actionPath: '/workspace',
};

describe('readActionInputs', () => {
  it('reads flat action inputs through the input provider', () => {
    const inputProvider: InputProvider = {
      getInput(name: string): string {
        return (
          {
            'base-directory': 'subdir',
            'cache-enabled': 'false',
            'job-mode': 'distributed-worker',
          }[name] ?? ''
        );
      },
    };

    expect(readActionInputs(inputProvider)).toMatchObject({
      configFile: '',
      baseDirectory: 'subdir',
      cacheEnabled: 'false',
      jobMode: 'distributed-worker',
    });
  });
});

describe('resolveActionInputsFromConfigFile', () => {
  it('loads YAML config and lets direct action inputs override file values', async () => {
    await withWorkspace(
      {
        '.github/buildish-mammoth-cache.yml': [
          'base-directory: project',
          'cache-enabled: false',
          'job-mode: distributed-aggregator',
          'dependent-jobs:',
          '  - worker_a',
          '  - worker_b',
          'cache-partitions:',
          '  - id: dependency-artifacts',
          '    read-only-layer: false',
          '    includes:',
          '      - caches/modules-2/files-2.1/**',
          '    excludes:',
          '      - caches/modules-*/metadata-*/**',
          '',
        ].join('\n'),
      },
      async (workspace) => {
        const rawInputs = await resolveActionInputsFromConfigFile(
          readActionInputs(
            createInputProvider({
              'config-file': '.github/buildish-mammoth-cache.yml',
              'cache-enabled': 'true',
              'dependent-jobs': 'aggregator',
            }),
          ),
          { workspace },
        );

        expect(rawInputs).toMatchObject({
          configFile: '.github/buildish-mammoth-cache.yml',
          baseDirectory: 'project',
          cacheEnabled: 'true',
          jobMode: 'distributed-aggregator',
          dependentJobs: 'aggregator',
        });

        const config = normalizeActionConfig(rawInputs, {
          phase: 'prepare',
          ciContext: { ...baseCiContext, workspace, actionPath: workspace },
          env: {},
        });

        expect(config).toMatchObject({
          baseDirectory: 'project',
          cacheEnabled: true,
          jobMode: 'distributed-aggregator',
          dependentJobs: ['aggregator'],
          cachePartitions: [
            {
              id: 'dependency-artifacts',
              readOnlyLayer: false,
              includes: ['caches/modules-2/files-2.1/**'],
              excludes: ['caches/modules-*/metadata-*/**'],
            },
          ],
        });
      },
    );
  });

  it('loads JSON config files', async () => {
    await withWorkspace(
      {
        '.github/buildish-mammoth-cache.json': JSON.stringify({
          'base-directory': 'project',
          'process-all-wrapper-files': true,
        }),
      },
      async (workspace) => {
        const rawInputs = await resolveActionInputsFromConfigFile(
          readActionInputs(
            createInputProvider({
              'config-file': '.github/buildish-mammoth-cache.json',
            }),
          ),
          { workspace },
        );

        expect(rawInputs).toMatchObject({
          baseDirectory: 'project',
          processAllWrapperFiles: 'true',
        });
      },
    );
  });

  it('rejects github-token in config files', async () => {
    await withWorkspace(
      {
        '.github/buildish-mammoth-cache.yml': ['github-token: should-not-be-here', ''].join('\n'),
      },
      async (workspace) => {
        await expect(
          resolveActionInputsFromConfigFile(
            readActionInputs(
              createInputProvider({
                'config-file': '.github/buildish-mammoth-cache.yml',
              }),
            ),
            { workspace },
          ),
        ).rejects.toThrow(/must not contain github-token/u);
      },
    );
  });

  it('rejects github-job-check-run-id in config files', async () => {
    await withWorkspace(
      {
        '.github/buildish-mammoth-cache.yml': ['github-job-check-run-id: 987654321', ''].join('\n'),
      },
      async (workspace) => {
        await expect(
          resolveActionInputsFromConfigFile(
            readActionInputs(
              createInputProvider({
                'config-file': '.github/buildish-mammoth-cache.yml',
              }),
            ),
            { workspace },
          ),
        ).rejects.toThrow(/contains unsupported key 'github-job-check-run-id'/u);
      },
    );
  });

  it('rejects config files that escape the workspace via symlinks', async () => {
    if (process.platform === 'win32') {
      return;
    }

    const outsideDirectory = await mkdtemp(
      path.join(os.tmpdir(), 'buildish-mammoth-cache-config-outside-'),
    );

    try {
      const outsideConfigPath = path.join(outsideDirectory, 'outside.yml');
      await writeFile(outsideConfigPath, 'cache-enabled: false\n', 'utf8');

      await withWorkspace({}, async (workspace) => {
        await symlink(outsideConfigPath, path.join(workspace, 'escaped.yml'));

        await expect(
          resolveActionInputsFromConfigFile(
            readActionInputs(
              createInputProvider({
                'config-file': 'escaped.yml',
              }),
            ),
            { workspace },
          ),
        ).rejects.toThrow(/must stay within the repository workspace after symlink resolution/u);
      });
    } finally {
      await rm(outsideDirectory, { recursive: true, force: true });
    }
  });
});

describe('normalizeActionConfig', () => {
  it('applies secure defaults for a push event', () => {
    const config = normalizeActionConfig(readActionInputs(emptyInputProvider()), {
      phase: 'prepare',
      ciContext: baseCiContext,
      env: {},
    });

    expect(config).toMatchObject({
      phase: 'prepare',
      baseDirectory: '.',
      cacheEnabled: true,
      readOnly: false,
      jobMode: 'standalone',
      workerArtifactRetentionDays: 7,
      allowDuplicateDependentDeltaPaths: false,
      allowMissingDependentJobs: true,
      cacheKeyPrefix: 'buildish-mammoth-cache-',
      cacheSchemaVersions: { gradle: 10, maven: 10 },
      cachePartitions: [],
      restoreCleanupMode: 'none',
      cacheGcMode: 'timestamp',
      cacheGcOlderThanDays: 14,
      wrapperSelectionMode: 'default',
      defaultWrapperPropertiesFile: 'gradle/wrapper/gradle-wrapper.properties',
    });
  });

  it.each(['1', '400'])('accepts worker artifact retention of %s days', (input) => {
    const config = normalizeActionConfig(
      readActionInputs(createInputProvider({ 'worker-artifact-retention-days': input })),
      { phase: 'prepare', ciContext: baseCiContext, env: {} },
    );
    expect(config.workerArtifactRetentionDays).toBe(Number(input));
  });

  it.each(['0', '-1', '1.5', '1day', 'NaN', 'Infinity', '1e2', '0x10', '401'])(
    'rejects invalid worker artifact retention %s',
    (input) => {
      expect(() =>
        normalizeActionConfig(
          readActionInputs(createInputProvider({ 'worker-artifact-retention-days': input })),
          { phase: 'prepare', ciContext: baseCiContext, env: {} },
        ),
      ).toThrow('worker-artifact-retention-days must be a whole number between 1 and 400.');
    },
  );

  it('parses cache partition overrides and restore cleanup mode', () => {
    const config = normalizeActionConfig(
      readActionInputs(
        createInputProvider({
          'cache-partitions': JSON.stringify([
            {
              id: 'dependency-artifacts',
              'read-only-layer': true,
              includes: ['caches/modules-2/files-2.1/**'],
              excludes: ['caches/modules-*/metadata-*/**'],
            },
            {
              id: 'custom-generated-jars',
              includes: ['caches/*/generated-gradle-jars/**'],
              excludes: [],
            },
          ]),
          'restore-cleanup-mode': 'prune-managed',
        }),
      ),
      {
        phase: 'prepare',
        ciContext: baseCiContext,
        env: {},
      },
    );

    expect(config.cachePartitions).toEqual([
      {
        id: 'dependency-artifacts',
        readOnlyLayer: true,
        includes: ['caches/modules-2/files-2.1/**'],
        excludes: ['caches/modules-*/metadata-*/**'],
      },
      {
        id: 'custom-generated-jars',
        includes: ['caches/*/generated-gradle-jars/**'],
        excludes: [],
      },
    ]);
    expect(config.restoreCleanupMode).toBe('prune-managed');
  });

  it('parses timestamp cache GC settings', () => {
    const config = normalizeActionConfig(
      readActionInputs(
        createInputProvider({
          'cache-gc-mode': 'timestamp',
          'cache-gc-older-than-days': '7',
        }),
      ),
      {
        phase: 'prepare',
        ciContext: baseCiContext,
        env: {},
      },
    );

    expect(config.cacheGcMode).toBe('timestamp');
    expect(config.cacheGcOlderThanDays).toBe(7);
  });

  it('rejects timestamp cache GC cutoffs below two days', () => {
    expect(() =>
      normalizeActionConfig(
        readActionInputs(createInputProvider({ 'cache-gc-older-than-days': '1' })),
        {
          phase: 'prepare',
          ciContext: baseCiContext,
          env: {},
        },
      ),
    ).toThrow(/cache-gc-older-than-days/u);
  });

  it('rejects cache partition include globs that do not end in /**', () => {
    expect(() =>
      normalizeActionConfig(
        readActionInputs(
          createInputProvider({
            'cache-partitions': JSON.stringify([
              {
                id: 'dependency-artifacts',
                includes: ['caches/modules-*/files-*'],
              },
            ]),
          }),
        ),
        {
          phase: 'prepare',
          ciContext: baseCiContext,
          env: {},
        },
      ),
    ).toThrow(/must end with '\/\*\*'/);
  });

  it('rejects cache partition globs that attempt traversal or unsupported syntax', () => {
    expect(() =>
      normalizeActionConfig(
        readActionInputs(
          createInputProvider({
            'cache-partitions': JSON.stringify([
              {
                id: 'dependency-artifacts',
                includes: ['../outside/**'],
              },
            ]),
          }),
        ),
        {
          phase: 'prepare',
          ciContext: baseCiContext,
          env: {},
        },
      ),
    ).toThrow(/must not use '\.\.' path traversal segments/);

    expect(() =>
      normalizeActionConfig(
        readActionInputs(
          createInputProvider({
            'cache-partitions': JSON.stringify([
              {
                id: 'dependency-artifacts',
                includes: ['caches/modules-2/files-2.1/**'],
                excludes: ['!caches/foo/**'],
              },
            ]),
          }),
        ),
        {
          phase: 'prepare',
          ciContext: baseCiContext,
          env: {},
        },
      ),
    ).toThrow(/must not be a negated glob/);
  });

  it('parses allow-duplicate-dependent-delta-paths explicitly', () => {
    const config = normalizeActionConfig(
      readActionInputs(createInputProvider({ 'allow-duplicate-dependent-delta-paths': 'true' })),
      {
        phase: 'prepare',
        ciContext: baseCiContext,
        env: {},
      },
    );

    expect(config.allowDuplicateDependentDeltaPaths).toBe(true);
  });

  it.each(['', 'explicit'])(
    'normalizes the environment-selected Gradle home (%s input)',
    (input) => {
      const home = path.join(os.tmpdir(), 'mammoth-cache-home') + '/./gradle/';
      const config = normalizeActionConfig(
        readActionInputs(createInputProvider(input ? { 'gradle-user-home': home } : {})),
        {
          phase: 'prepare',
          ciContext: baseCiContext,
          env: { GRADLE_USER_HOME: home },
        },
      );
      expect(config.gradleUserHome).toBe(path.resolve(home));
    },
  );

  it('defaults to read-only on pull requests', () => {
    const config = normalizeActionConfig(readActionInputs(emptyInputProvider()), {
      phase: 'prepare',
      ciContext: { ...baseCiContext, eventName: 'pull_request', isPullRequest: true },
      env: {},
    });

    expect(config.readOnly).toBe(true);
  });

  it('defaults to read-only on pull_request_target events', () => {
    const config = normalizeActionConfig(readActionInputs(emptyInputProvider()), {
      phase: 'prepare',
      ciContext: { ...baseCiContext, eventName: 'pull_request_target', isPullRequest: true },
      env: {},
    });

    expect(config.readOnly).toBe(true);
  });

  it('does not let repository config lower the pull-request read-only floor', async () => {
    await withWorkspace({ 'cache.yml': 'read-only: false\n' }, async (workspace) => {
      const rawInputs = await resolveActionInputsFromConfigFile(
        readActionInputs(createInputProvider({ 'config-file': 'cache.yml' })),
        { workspace },
      );

      const config = normalizeActionConfig(rawInputs, {
        phase: 'prepare',
        ciContext: { ...baseCiContext, eventName: 'pull_request', isPullRequest: true },
        env: {},
      });

      expect(config.readOnly).toBe(true);
    });
  });

  it('lets a direct workflow input lower the pull-request read-only floor', () => {
    const config = normalizeActionConfig(
      readActionInputs(createInputProvider({ 'read-only': 'false' })),
      {
        phase: 'prepare',
        ciContext: { ...baseCiContext, eventName: 'pull_request', isPullRequest: true },
        env: {},
      },
    );

    expect(config.readOnly).toBe(false);
  });

  it('keeps workflow_dispatch writable by default', () => {
    const config = normalizeActionConfig(readActionInputs(emptyInputProvider()), {
      phase: 'prepare',
      ciContext: {
        ...baseCiContext,
        eventName: 'workflow_dispatch',
        resolvedRefName: 'release/2026.03',
        safeRefName: 'release-2026.03',
      },
      env: {},
    });

    expect(config.readOnly).toBe(false);
  });

  it('keeps schedule runs writable by default', () => {
    const config = normalizeActionConfig(readActionInputs(emptyInputProvider()), {
      phase: 'prepare',
      ciContext: {
        ...baseCiContext,
        eventName: 'schedule',
        resolvedRefName: 'main',
        safeRefName: 'main',
      },
      env: {},
    });

    expect(config.readOnly).toBe(false);
  });

  it('normalizes explicit wrapper file paths under the configured base directory', () => {
    const config = normalizeActionConfig(
      readActionInputs(
        createInputProvider({
          'base-directory': 'tools',
          'wrapper-properties-files': 'app/gradle/wrapper/gradle-wrapper.properties',
        }),
      ),
      {
        phase: 'prepare',
        ciContext: baseCiContext,
        env: {},
      },
    );

    expect(config.wrapperSelectionMode).toBe('explicit');
    expect(config.wrapperPropertiesFiles).toEqual([
      'tools/app/gradle/wrapper/gradle-wrapper.properties',
    ]);
  });

  it('accepts Windows-style relative config paths and normalizes them to POSIX', () => {
    const config = normalizeActionConfig(
      readActionInputs(
        createInputProvider({
          'base-directory': 'tools\\nested',
          'wrapper-properties-files': 'app\\gradle\\wrapper\\gradle-wrapper.properties',
        }),
      ),
      {
        phase: 'prepare',
        ciContext: baseCiContext,
        env: {},
      },
    );

    expect(config.baseDirectory).toBe('tools/nested');
    expect(config.wrapperPropertiesFiles).toEqual([
      'tools/nested/app/gradle/wrapper/gradle-wrapper.properties',
    ]);
  });

  it('rejects conflicting wrapper selection configuration', () => {
    expect(() =>
      normalizeActionConfig(
        readActionInputs(
          createInputProvider({
            'process-all-wrapper-files': 'true',
            'wrapper-properties-files': 'gradle/wrapper/gradle-wrapper.properties',
          }),
        ),
        {
          phase: 'prepare',
          ciContext: baseCiContext,
          env: {},
        },
      ),
    ).toThrow(/cannot be combined/);
  });

  it('rejects Windows absolute paths for repository-relative inputs', () => {
    expect(() =>
      normalizeActionConfig(
        readActionInputs(createInputProvider({ 'base-directory': 'C:\\workspace' })),
        {
          phase: 'prepare',
          ciContext: baseCiContext,
          env: {},
        },
      ),
    ).toThrow(/base-directory must be a relative path/u);
  });

  it('rejects rooted Windows paths for repository-relative inputs', () => {
    expect(() =>
      normalizeActionConfig(
        readActionInputs(createInputProvider({ 'base-directory': '\\Windows\\System32' })),
        {
          phase: 'prepare',
          ciContext: baseCiContext,
          env: {},
        },
      ),
    ).toThrow(/base-directory must be a relative path/u);
  });

  it('rejects setup-java=true', () => {
    expect(() =>
      normalizeActionConfig(readActionInputs(createInputProvider({ 'setup-java': 'true' })), {
        phase: 'prepare',
        ciContext: baseCiContext,
        env: {},
      }),
    ).toThrow(/Run actions\/setup-java before this action instead/);
  });
});

function emptyInputProvider(): InputProvider {
  return createInputProvider({});
}

function createInputProvider(values: Record<string, string>): InputProvider {
  return {
    getInput(name: string): string {
      return values[name] ?? '';
    },
  };
}

async function withWorkspace(
  files: Record<string, string>,
  testBody: (workspace: string) => Promise<void>,
): Promise<void> {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'buildish-mammoth-cache-action-config-'));

  try {
    for (const [relativePath, contents] of Object.entries(files)) {
      const absolutePath = path.join(workspace, relativePath);
      await mkdir(path.dirname(absolutePath), { recursive: true });
      await writeFile(absolutePath, contents, 'utf8');
    }

    await testBody(workspace);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}
