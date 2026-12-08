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

import { gradleResolver } from './quiescence-fixture';
import { mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { build } from 'esbuild';
import {
  runStreamingPrepare,
  STREAMING_INVOCATION_STATE,
} from '../../../src/phases/streaming/prepare';
import { runStreamingPost } from '../../../src/phases/streaming/post';
import {
  decodeInvocationAnchor,
  OpenedInvocation,
} from '../../../src/cache/streaming/lifecycle/invocation';
import { LifecycleHandoff } from '../../../src/cache/streaming/lifecycle/lifecycle-handoff';
import { dependencyGcSchedule } from '../../../src/cache/streaming/lifecycle/dependency-gc-schedule';
import { MetadataBaseRestore } from '../../../src/cache/streaming/metadata/metadata-base-restore';
import {
  installGradleBuildResultCapture,
  cleanupGradleBuildResultCapture,
} from '../../../src/build-tool/gradle/build-results';
import {
  INIT_SCRIPT_FILE_NAME,
  OPERATIONAL_CAPTURE_FILE,
  SERVICE_PLUGIN_FILE_NAME,
} from '../../../src/build-tool/gradle/build-result-capture-scripts';
import { JOB_PREPARE_FAILED_STATE } from '../../../src/guard/job-single-run';
import { memoryArtifacts } from './memory-artifact-fixture';
import { escapeHtml, escapeSummaryText } from '../../../src/util/html';
import { SELF_HOSTED_RUNNERS_DOCS_URL } from '../../../src/util/docs-links';
import { fixture, captureLines, setGenerationSweepAt } from './provider-composition-fixtures';

it.each(['maven', 'gradle'] as const)(
  'uses the guarded %s prepare/post composition and reports only after frozen post completion',
  async (tool) => {
    const f = await fixture(tool);
    await runStreamingPrepare(f.deps);
    const raw = f.state.get(STREAMING_INVOCATION_STATE)!;
    expect(raw.length).toBeLessThan(4096);
    expect(f.outputs.get('base-cache-restore-status')).toBe('miss');
    expect(f.outputs.get('dependency-gc-due')).toBe('unknown');
    await mkdir(f.home + '/data');
    await writeFile(f.home + '/data/file', 'built');
    if (tool === 'gradle') {
      f.post = {
        ...f.post,
        lifecycle: gradleResolver({
          inspect: async () => ({ remaining: false, uncertain: false }),
        }),
      };
    }
    f.backend.mockImplementationOnce(async () => {
      expect(captureLines(f)[0]).toBe('Mammoth capture summary (complete):');
      expect(captureLines(f)[1]).toContain('captured=1 files/5 logical bytes');
      return f.sdk.backend;
    });
    f.loadReport.mockImplementation(async () => {
      const a = decodeInvocationAnchor(raw);
      if (a[0] !== 'streaming-lifecycle') {
        throw new Error('anchor');
      }
      const opened = await OpenedInvocation.open(a, f.budget);
      expect(opened.state[7]?.[1]).toBe('published');
      return { anyBuildFailed: false, warnings: [], summaryLines: [], logLines: [], builds: [] };
    });
    expect((await runStreamingPost(f.post)).outcome).toBe('published');
    expect(f.removeHooks).toHaveBeenCalledTimes(1);
    expect(f.loadReport).toHaveBeenCalledWith(tool, f.ci.tempDirectory);
    expect(f.sink.publishSummary).toHaveBeenCalledTimes(1);
    await expect(runStreamingPrepare(f.deps)).rejects.toThrow('already');
    expect(f.provision).toHaveBeenCalledTimes(1);
  },
);

it.each(['gradle', 'maven'] as const)(
  'checks only the %s fallback record before ordinary workers restore its objects',
  async (tool) => {
    const publisher = await fixture(tool);
    const prepared = await runStreamingPrepare(publisher.deps);
    if (!('store' in prepared)) {
      throw new Error('Expected a normal prepare.');
    }
    await mkdir(publisher.home + '/data');
    await writeFile(publisher.home + '/data/file', 'built');
    const published = await runStreamingPost({
      ...publisher.post,
      lifecycle: publisher.deps.lifecycle,
    });
    if (published.outcome !== 'published' || !published.key) {
      throw new Error('Expected a published generation.');
    }
    const model = prepared.store.codec.options.model;
    const sdk = publisher.sdk.backend;
    const generation = await setGenerationSweepAt(publisher, published.key, model, 1000);
    expect(generation[8].some((entry) => entry[0] === 'object')).toBe(true);

    const planner = await fixture(tool, { 'job-mode': 'prepare-only', 'read-only': 'true' });
    const backend = vi.spyOn(sdk, 'restoreCache');
    const ci = {
      ...planner.ci,
      resolvedRefName: 'feature',
      defaultBranch: publisher.ci.resolvedRefName,
    };
    const dueAt = 1000 + planner.config.dependencyGcIntervalMs;
    const deps = {
      ...planner.deps,
      ciProvider: { ...planner.deps.ciProvider, context: ci },
      cacheBackend: async () => sdk,
      now: () => dueAt - 1,
    };
    expect(await runStreamingPrepare(deps)).toEqual({ outcome: 'generation-checked' });
    expect([...planner.outputs]).toEqual([['dependency-gc-due', 'false']]);
    expect(backend).toHaveBeenCalledTimes(1);
    expect(backend.mock.calls[0]![0].map((entry) => path.basename(entry))).toEqual(['record.json']);
    expect(planner.provision).not.toHaveBeenCalled();
    expect(planner.hooks).not.toHaveBeenCalled();
    expect(planner.artifacts.list).not.toHaveBeenCalled();
    expect(planner.state.size).toBe(0);
    expect(await readdir(planner.ci.tempDirectory!)).toEqual([]);
    await expect(readdir(planner.home)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await runStreamingPost(planner.post)).outcome).toBe('skipped');
    expect(planner.backend).not.toHaveBeenCalled();

    backend.mockClear();
    const worker = await fixture(tool, { 'job-mode': 'distributed-worker' });
    await runStreamingPrepare({
      ...worker.deps,
      ciProvider: {
        ...worker.deps.ciProvider,
        context: { ...ci, tempDirectory: worker.ci.tempDirectory },
      },
      cacheBackend: async () => sdk,
      now: () => dueAt,
    });
    expect(worker.outputs.get('restored-cache-key')).toBe(generation[11]);
    expect(worker.outputs.get('dependency-gc-due')).toBe('true');
    expect(backend).toHaveBeenCalledTimes(2);
    expect(await readFile(worker.home + '/data/file', 'utf8')).toBe('built');
    expect(dependencyGcSchedule(planner.config, generation, dueAt)).toEqual({
      due: 'true',
      force: false,
    });
    const forceAt = dueAt + planner.config.dependencyGcForceGraceMs!;
    expect(dependencyGcSchedule(planner.config, generation, forceAt - 1).force).toBe(false);
    expect(dependencyGcSchedule(planner.config, generation, forceAt).force).toBe(true);
    generation[12] = null;
    expect(dependencyGcSchedule(planner.config, generation, dueAt)).toEqual({
      due: 'true',
      force: true,
    });
    expect(
      dependencyGcSchedule(
        { ...planner.config, dependencyGcForceGraceMs: null },
        generation,
        dueAt,
      ),
    ).toEqual({
      due: 'true',
      force: false,
    });
  },
);

it.each([
  [{}, true, 'unknown'],
  [{}, false, 'unknown'],
  [{ 'cache-gc-mode': 'off' }, false, 'false'],
  [{ 'cache-enabled': 'false' }, true, 'false'],
  [{ 'cleanup-enabled': 'false' }, true, 'false'],
] as const)(
  'reports the prepare-only hint for settings %o, availability %s',
  async (settings, available, due) => {
    const f = await fixture('maven', { 'job-mode': 'prepare-only', ...settings });
    f.sdk.backend.isFeatureAvailable = () => available;
    await runStreamingPrepare(f.deps);
    expect([...f.outputs]).toEqual([['dependency-gc-due', due]]);
  },
);

it.each(['availability probe', 'restore'] as const)(
  'reports an indeterminate prepare-only %s and retires its empty scratch',
  async (operation) => {
    const f = await fixture('maven', { 'job-mode': 'prepare-only' });
    const reason = new Error('backend unavailable');
    if (operation === 'availability probe') {
      vi.spyOn(f.sdk.backend, 'isFeatureAvailable').mockImplementation(() => {
        throw reason;
      });
    } else {
      vi.spyOn(f.sdk.backend, 'restoreCache').mockRejectedValue(reason);
    }
    await runStreamingPrepare(f.deps);
    expect([...f.outputs]).toEqual([['dependency-gc-due', 'unknown']]);
    expect(f.warning).toHaveBeenCalledWith(expect.stringContaining('backend unavailable'));
    expect(await readdir(f.ci.tempDirectory!)).toEqual([]);
  },
);

it('retains prepare-only scratch when guarded retirement fails', async () => {
  const f = await fixture('maven', { 'job-mode': 'prepare-only' });
  vi.spyOn(MetadataBaseRestore.prototype, 'dispose').mockRejectedValueOnce(
    new Error('retirement failed'),
  );
  await expect(runStreamingPrepare(f.deps)).rejects.toThrow('retirement failed');
  expect([...f.outputs]).toEqual([]);
  expect(await readdir(f.ci.tempDirectory!)).toEqual([
    expect.stringMatching(/^mammoth-generation-/u),
  ]);
});

it('canonicalizes repeated configured producers before freezing and requests them once in first-occurrence order', async () => {
  const service = memoryArtifacts();
  for (const job of ['A', 'B']) {
    const worker = await fixture('maven', { 'job-mode': 'distributed-worker' });
    await runStreamingPrepare({
      ...worker.deps,
      ciProvider: {
        ...worker.deps.ciProvider,
        context: { ...worker.ci, jobName: job },
      },
    });
    await mkdir(worker.home + '/data');
    await writeFile(worker.home + '/data/only-' + job, job);
    expect(
      (
        await runStreamingPost({
          ...worker.post,
          artifactBackend: async () => service.api,
        })
      ).outcome,
    ).toBe('worker-uploaded');
  }
  const f = await fixture('maven', {
    'job-mode': 'distributed-aggregator',
    'dependent-jobs': 'B,A,B',
  });
  expect(f.config.dependentJobs).toEqual(['B', 'A', 'B']);
  await runStreamingPrepare({
    ...f.deps,
    ciProvider: {
      ...f.deps.ciProvider,
      context: { ...f.ci, jobName: 'parent' },
    },
    artifactBackend: async () => service.api,
  });
  const anchor = decodeInvocationAnchor(f.state.get(STREAMING_INVOCATION_STATE)!);
  if (anchor[0] !== 'streaming-lifecycle') {
    throw new Error('anchor');
  }
  const opened = await OpenedInvocation.open(anchor, f.budget),
    handoff = await LifecycleHandoff.read(opened.store, opened.state[6]!, { budget: f.budget });
  try {
    expect(opened.bindings[8][10]).toEqual(['B', 'A']);
    expect(handoff.header[11]).toBe(2);
  } finally {
    handoff.close();
  }
  expect(service.list).toHaveBeenCalledTimes(1);
  // Downloads run concurrently; the selection order is asserted through the bindings above.
  expect(service.download.mock.calls.map(([id]) => id).sort()).toEqual([1, 2]);
  expect(await readFile(f.home + '/data/only-A', 'utf8')).toBe('A');
  expect(await readFile(f.home + '/data/only-B', 'utf8')).toBe('B');
}, 20_000);
it('duplicate and missing prepare stop before anchor, backends, reports or deferred provider graph', async () => {
  const f = await fixture();
  expect((await runStreamingPost(f.post)).outcome).toBe('skipped');
  expect(f.backend).not.toHaveBeenCalled();
  expect(f.loadReport).not.toHaveBeenCalled();
  await runStreamingPrepare(f.deps);
  await expect(runStreamingPrepare(f.deps)).rejects.toThrow();
  expect((await runStreamingPost(f.post)).outcome).toBe('skipped');
  expect(f.backend).not.toHaveBeenCalled();
});

it('failed prepare cleans only known hooks without reading reports or publishing a required worker success', async () => {
  const f = await fixture('maven', { 'job-mode': 'distributed-worker' });
  f.hooks.mockRejectedValue(new Error('hook failure'));
  await expect(runStreamingPrepare(f.deps)).rejects.toThrow('hook failure');
  expect(f.state.get(JOB_PREPARE_FAILED_STATE)).toBe('true');
  expect((await runStreamingPost(f.post)).outcome).toBe('skipped');
  expect(f.artifacts.upload).not.toHaveBeenCalled();
  expect(f.loadReport).not.toHaveBeenCalled();
  const a = decodeInvocationAnchor(f.state.get(STREAMING_INVOCATION_STATE)!);
  if (a[0] !== 'streaming-lifecycle') {
    throw new Error('anchor');
  }
  const state = (await OpenedInvocation.open(a, f.budget)).state;
  expect(state[4]).toBe('prepare-failed');
  expect(state[7]).toBeNull();
  expect(f.removeHooks).toHaveBeenCalledExactlyOnceWith(a[2], a[4][7]);
});
it.each(['disabled', 'read-only'] as const)(
  '%s preserves provisioning/report behavior without a post backend',
  async (mode) => {
    const f = await fixture(
      'maven',
      mode === 'disabled' ? { 'cache-enabled': 'false' } : { 'read-only': 'true' },
    );
    await runStreamingPrepare(f.deps);
    expect(f.provision).toHaveBeenCalledTimes(1);
    expect((await runStreamingPost(f.post)).outcome).toBe(mode);
    expect(captureLines(f)).toEqual([]);
    expect(f.backend).not.toHaveBeenCalled();
    expect(f.artifacts.upload).not.toHaveBeenCalled();
    expect(f.loadReport).toHaveBeenCalledTimes(1);
  },
);
it('a denied Gradle window reports retained activity once without report/sink/backend SDK dependencies', async () => {
  const f = await fixture('gradle');
  await runStreamingPrepare(f.deps);
  const anchor = decodeInvocationAnchor(f.state.get(STREAMING_INVOCATION_STATE)!);
  if (anchor[0] !== 'streaming-lifecycle') {
    throw new Error('anchor');
  }
  const opened = await OpenedInvocation.open(anchor, f.budget);
  const facts = await LifecycleHandoff.read(opened.store, opened.state[6]!, { budget: f.budget });
  let activityPath: string;
  try {
    activityPath = opened.store.root.resolve(facts.header[9][2]);
  } finally {
    facts.close();
  }
  const original = await readFile(activityPath);
  const warning = vi.spyOn(f.host, 'warning');
  expect(
    (
      await runStreamingPost({
        ...f.post,
        lifecycle: gradleResolver({
          inspect: async () => ({ remaining: false, uncertain: true }),
          exitGraceMs: 0,
        }),
      })
    ).outcome,
  ).toBe('skipped-not-quiescent');
  expect(warning).toHaveBeenCalledTimes(1);
  expect(warning.mock.calls[0][0]).toMatch(/^Cache save skipped: /);
  expect(warning.mock.calls[0][0]).toContain(activityPath);
  expect(warning.mock.calls[0][0]).toContain(
    'owned snapshots/activity retained for manual handling',
  );
  expect(await readFile(activityPath)).toEqual(original);
  expect(f.backend).not.toHaveBeenCalled();
  expect(f.loadReport).not.toHaveBeenCalled();
  expect(f.sink.publishSummary).not.toHaveBeenCalled();
});
it('guard and GitHub factory modules defer provider SDK/config/build-tool graphs and streaming entrypoints are selected', async () => {
  const built = await build({
    entryPoints: [
      '../../../src/phases/streaming/post.ts',
      '../../../src/ci/github/streaming.ts',
    ].map((entry) => fileURLToPath(new URL(entry, import.meta.url))),
    outdir: 'build/unused-streaming-graph',
    bundle: true,
    write: false,
    metafile: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    splitting: true,
  });
  const main = Object.values(built.metafile.outputs).find(
    (o) => o.entryPoint === 'src/phases/streaming/post.ts',
  )!;
  expect(
    Object.keys(main.inputs).some(
      (p) =>
        p.includes('src/config/') ||
        /src\/build-tool\/(?:gradle|maven)\//.test(p) ||
        p.includes('src/ci/github/'),
    ),
  ).toBe(false);
  const { readFile } = await import('node:fs/promises');
  for (const tool of ['gradle', 'maven']) {
    for (const phase of ['main', 'post']) {
      expect(await readFile('src/ci/github/' + tool + '/' + phase + '.ts', 'utf8')).toContain(
        'streaming',
      );
    }
  }
});

it.each(['disabled', 'read-only'] as const)(
  'removes actual Gradle summary hooks in %s without post config rereads',
  async (mode) => {
    const f = await fixture(
      'gradle',
      mode === 'disabled' ? { 'cache-enabled': 'false' } : { 'read-only': 'true' },
    );
    f.hooks.mockImplementation(async () => installGradleBuildResultCapture(f.home, f.ci));
    await runStreamingPrepare(f.deps);
    for (const name of [INIT_SCRIPT_FILE_NAME, SERVICE_PLUGIN_FILE_NAME]) {
      expect(await readFile(f.home + '/init.d/' + name, 'utf8')).toBeTruthy();
    }
    await runStreamingPost({
      ...f.post,
      removeHooks: async (root) => cleanupGradleBuildResultCapture(root),
    });
    for (const name of [INIT_SCRIPT_FILE_NAME, SERVICE_PLUGIN_FILE_NAME]) {
      await expect(readFile(f.home + '/init.d/' + name)).rejects.toMatchObject({ code: 'ENOENT' });
    }
    expect(f.loadReport).toHaveBeenCalledWith('gradle', f.ci.tempDirectory);
    expect(f.backend).not.toHaveBeenCalled();
  },
);
it('rounds fractional worker GC age conservatively once and freezes that scalar', async () => {
  const f = await fixture('maven', {
    'job-mode': 'distributed-worker',
    'cache-gc-mode': 'timestamp',
    'cache-gc-older-than-days': '2.3456789',
  });
  await runStreamingPrepare(f.deps);
  const anchor = decodeInvocationAnchor(f.state.get(STREAMING_INVOCATION_STATE)!);
  if (anchor[0] !== 'streaming-lifecycle') {
    throw new Error('anchor');
  }
  const opened = await OpenedInvocation.open(anchor, f.budget),
    handoff = await LifecycleHandoff.read(opened.store, opened.state[6]!, { budget: f.budget });
  try {
    expect(handoff.header[7]).toBe(202666657);
  } finally {
    handoff.close();
  }
});
it.each([true, false])(
  'aggregator without configured producer requests reports not-configured, enabled=%s',
  async (enabled) => {
    const f = await fixture('maven', {
      'job-mode': 'distributed-aggregator',
      'cache-enabled': String(enabled),
    });
    await runStreamingPrepare(f.deps);
    expect(f.outputs.get('dependent-delta-status')).toBe('not-configured');
    expect(f.outputs.get('dependent-delta-artifact-count')).toBe('0');
    expect(f.outputs.get('overlay-fs-active')).toBe('false');
  },
);

const metadataPartitions = (writer?: string) =>
  JSON.stringify([
    {
      id: 'meta',
      includes: ['meta/**'],
      publication: 'single-writer',
      ...(writer ? { writer } : {}),
    },
  ]);
const writerNoticePattern = /^No writer is configured for single-writer partition meta\./;

it.each([
  ['worker-a', 'worker-a'],
  ['', '<worker job>'],
])(
  'a writable aggregator without a configured writer warns and summarizes, dependent-jobs=%j',
  async (dependentJobs, example) => {
    const f = await fixture('gradle', {
      'job-mode': 'distributed-aggregator',
      'cache-partitions': metadataPartitions(),
      ...(dependentJobs ? { 'dependent-jobs': dependentJobs } : {}),
    });
    await runStreamingPrepare({ ...f.deps, reportSink: async () => f.sink });
    const notices = f.warning.mock.calls
      .map(([line]) => line)
      .filter((line) => /^No writer/.test(line));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatch(writerNoticePattern);
    expect(notices[0]).toContain(`(for example "${example}")`);
    expect(f.sink.publishSummary).toHaveBeenCalledWith(
      expect.arrayContaining(['- Warning: ' + escapeSummaryText(notices[0])]),
    );
  },
);

it.each([
  ['writer configured', { 'job-mode': 'distributed-aggregator' }, 'worker-a'],
  [
    'read-only aggregator',
    { 'job-mode': 'distributed-aggregator', 'read-only': 'true' },
    undefined,
  ],
  ['worker', { 'job-mode': 'distributed-worker' }, undefined],
  ['standalone', {}, undefined],
] as const)('no writer notice for %s', async (_name, inputs, writer) => {
  const f = await fixture('gradle', {
    ...inputs,
    'cache-partitions': metadataPartitions(writer),
  });
  await runStreamingPrepare({ ...f.deps, reportSink: async () => f.sink });
  expect(f.warning.mock.calls.flat().filter((line) => /^No writer/.test(line))).toEqual([]);
  expect(
    f.sink.publishSummary.mock.calls.flat(2).filter((line) => /^No writer/.test(line)),
  ).toEqual([]);
});

const code = (text: string) => '<code>' + escapeSummaryText(text) + '</code>';
const summaryLines = (f: Awaited<ReturnType<typeof fixture>>) =>
  (f.sink.publishSummary.mock.calls[0] as unknown as [readonly string[]])[0];
const fallbackNotices = (f: Awaited<ReturnType<typeof fixture>>) =>
  f.warning.mock.calls.map(([line]) => line).filter((line) => /^Writer '/.test(line));

it.each([
  ['pull request on a self-hosted runner', true, true, true],
  ['push on a self-hosted runner', false, true, false],
  ['pull request on a GitHub-hosted runner', true, false, false],
] as const)(
  'self-hosted runner note for %s',
  async (_name, isPullRequest, selfHostedRunner, expected) => {
    const f = await fixture('gradle');
    await runStreamingPrepare({
      ...f.deps,
      ciProvider: {
        ...f.deps.ciProvider,
        context: { ...f.ci, isPullRequest, selfHostedRunner },
      },
      reportSink: async () => f.sink,
    });
    const notes = summaryLines(f).filter((line) => line.startsWith('- Note: '));
    if (expected) {
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain(
        `<a href="${escapeHtml(SELF_HOSTED_RUNNERS_DOCS_URL)}">Runner isolation guidance</a>`,
      );
    } else {
      expect(notes).toEqual([]);
    }
  },
);

it('an aggregator warns and summarizes when a named writer contributes nothing on a miss', async () => {
  const f = await fixture('gradle', {
    'job-mode': 'distributed-aggregator',
    'cache-partitions': metadataPartitions('worker-a'),
  });
  await runStreamingPrepare({ ...f.deps, reportSink: async () => f.sink });
  expect(fallbackNotices(f)).toEqual([
    "Writer 'worker-a' contributed no snapshot for single-writer partition 'meta'. " +
      'No previous snapshot exists, so the partition stays empty.',
  ]);
  expect(f.sink.publishSummary).toHaveBeenCalledWith(
    expect.arrayContaining([
      '- Warning: ' + escapeSummaryText(fallbackNotices(f)[0]),
      `- Partition ${code('meta')}: empty (writer ${code('worker-a')} absent, no previous snapshot)`,
    ]),
  );
});

it('an aggregator reports that it keeps the previous snapshot of an absent named writer', async () => {
  const partitions = metadataPartitions('worker-a');
  const publisher = await fixture('gradle', { 'cache-partitions': partitions });
  await runStreamingPrepare(publisher.deps);
  await mkdir(publisher.home + '/meta');
  await writeFile(publisher.home + '/meta/index', 'resolved');
  const published = await runStreamingPost({
    ...publisher.post,
    lifecycle: publisher.deps.lifecycle,
  });
  expect(published.outcome).toBe('published');

  const f = await fixture('gradle', {
    'job-mode': 'distributed-aggregator',
    'cache-partitions': partitions,
  });
  await runStreamingPrepare({
    ...f.deps,
    cacheBackend: async () => publisher.sdk.backend,
    reportSink: async () => f.sink,
  });
  expect(fallbackNotices(f)).toEqual([
    "Writer 'worker-a' contributed no snapshot for single-writer partition 'meta'. " +
      'The previous snapshot is published unchanged.',
  ]);
});

async function uploadWorker(
  service: ReturnType<typeof memoryArtifacts>,
  job: string,
  inputs: Record<string, string>,
) {
  const worker = await fixture('gradle', { 'job-mode': 'distributed-worker', ...inputs });
  await runStreamingPrepare({
    ...worker.deps,
    ciProvider: { ...worker.deps.ciProvider, context: { ...worker.ci, jobName: job } },
  });
  await mkdir(worker.home + '/meta');
  await writeFile(worker.home + '/meta/index', 'resolved by ' + job);
  expect(
    (
      await runStreamingPost({
        ...worker.post,
        artifactBackend: async () => service.api,
        omittedIssueContext: async () => ({ runner: 'linux/x64', jobUrl: null }),
      })
    ).outcome,
  ).toBe('worker-uploaded');
  return worker;
}

it('an aggregator reports merged, ignored and other-family workers without a writer fallback', async () => {
  const service = memoryArtifacts(),
    partitions = metadataPartitions('worker-a');
  const writer = await uploadWorker(service, 'worker-a', { 'cache-partitions': partitions });
  expect(writer.sink.publishSummary).toHaveBeenCalledWith(
    expect.arrayContaining([`- Producer: ${code('worker-a')} (attempt 1, linux/x64)`]),
  );
  await uploadWorker(service, 'worker-b', { 'cache-partitions': partitions });
  await uploadWorker(service, 'worker-c', {
    'cache-partitions': partitions,
    'cache-key-prefix': 'other-family-',
  });

  const f = await fixture('gradle', {
    'job-mode': 'distributed-aggregator',
    'cache-partitions': partitions,
    'dependent-jobs': 'worker-a',
  });
  await runStreamingPrepare({
    ...f.deps,
    ciProvider: { ...f.deps.ciProvider, context: { ...f.ci, jobName: 'aggregator' } },
    artifactBackend: async () => service.api,
    reportSink: async () => f.sink,
  });
  expect(fallbackNotices(f)).toEqual([]);
  expect(await readFile(f.home + '/meta/index', 'utf8')).toBe('resolved by worker-a');
  const ignored =
    '1 worker producer in this cache family uploaded artifacts that match no requested job, ' +
    "so they were not merged. Check that dependent-jobs lists every worker, using each matrix cell's " +
    'producer name.';
  expect(f.warning).toHaveBeenCalledWith(ignored);
  const summary = summaryLines(f);
  expect(summary).toEqual(
    expect.arrayContaining([
      `- Producer: ${code('aggregator')} (linux/x64)`,
      `- Partition ${code('meta')}: snapshot from ${code('worker-a')}`,
      `- Merged workers: ${code('worker-a')} (attempt 1)`,
      '- Not considered: worker artifacts from 1 other Mammoth cache family in this run',
      '- Warning: ' + escapeSummaryText(ignored),
      `- Job results: not passed; set ${code('github-needs: ${{ toJSON(needs) }}')} to explain missing workers`,
    ]),
  );
  expect(summary.some((line) => line.startsWith('- Cache family: <code>mammoth'))).toBe(true);
}, 30_000);

it('explains missing workers from the job results in needs', async () => {
  const service = memoryArtifacts(),
    partitions = metadataPartitions('worker-a');
  await uploadWorker(service, 'worker-a', { 'cache-partitions': partitions });
  const f = await fixture('gradle', {
    'job-mode': 'distributed-aggregator',
    'cache-partitions': partitions,
    'dependent-jobs': 'worker-a, worker-b, build-25, lint',
  });
  await runStreamingPrepare({
    ...f.deps,
    ciProvider: {
      ...f.deps.ciProvider,
      context: {
        ...f.ci,
        jobName: 'aggregator',
        upstreamJobResults: { 'worker-a': 'success', 'worker-b': 'skipped', build: 'success' },
      },
    },
    artifactBackend: async () => service.api,
    reportSink: async () => f.sink,
  });
  const silent =
    'Dependent job build-25 succeeded but uploaded no worker artifact. Check that the job runs ' +
    'Mammoth with job-mode: distributed-worker and that its producer name matches dependent-jobs.';
  const outside =
    'Dependent jobs not in needs: lint. The aggregator may start before they upload. ' +
    'Add each job to needs, or start its producer name with its job ID.';
  expect(f.warning).toHaveBeenCalledWith(
    expect.stringContaining(
      'Dependent jobs without a worker artifact: worker-b (skipped), ' +
        'build-25 (succeeded without an artifact), lint (not in needs).',
    ),
  );
  expect(f.warning).toHaveBeenCalledWith(silent);
  expect(f.warning).toHaveBeenCalledWith(outside);
  expect(summaryLines(f)).toEqual(
    expect.arrayContaining([
      `- Listed but missing: ${code('worker-b')} (skipped), ${code('build-25')} ` +
        `(succeeded without an artifact), ${code('lint')} (not in needs)`,
      `- Listed but not in needs: ${code('lint')}`,
      '- Warning: ' + escapeSummaryText(silent),
      '- Warning: ' + escapeSummaryText(outside),
    ]),
  );
}, 30_000);

it.each([
  [
    'aggregator without requests',
    { 'job-mode': 'distributed-aggregator' },
    undefined,
    '- Merged workers: none requested (dependent-jobs is empty)',
  ],
  ['standalone', {}, 'worker-a', `- Partition ${code('meta')}: published by this job`],
  [
    'worker that is not the writer',
    { 'job-mode': 'distributed-worker' },
    'worker-a',
    `- Partition ${code('meta')}: written by ${code('worker-a')}`,
  ],
  [
    'read-only job',
    { 'read-only': 'true' },
    'worker-a',
    `- Partition ${code('meta')}: writer ${code('worker-a')}`,
  ],
] as const)('summarizes the topology of a %s', async (_name, inputs, writer, line) => {
  const f = await fixture('gradle', {
    ...inputs,
    'cache-partitions': metadataPartitions(writer),
  });
  await runStreamingPrepare({ ...f.deps, reportSink: async () => f.sink });
  expect(summaryLines(f)).toEqual(
    expect.arrayContaining([`- Producer: ${code(f.ci.jobName)} (linux/x64)`, line]),
  );
});

it.each(['base', 'read-only', 'worker', 'disabled'] as const)(
  'selects Gradle capture only after prepare admission for a %s job',
  async (mode) => {
    const f = await fixture(
      'gradle',
      mode === 'read-only'
        ? { 'read-only': 'true' }
        : mode === 'worker'
          ? { 'job-mode': 'distributed-worker' }
          : mode === 'disabled'
            ? { 'cache-enabled': 'false' }
            : {},
    );
    const resolver = vi.fn(f.deps.lifecycle);
    await runStreamingPrepare({ ...f.deps, lifecycle: resolver });
    expect(resolver).toHaveBeenCalledTimes(mode === 'disabled' ? 0 : 1);
    if (mode !== 'disabled') {
      expect(resolver).toHaveBeenCalledWith('gradle');
    }
    expect(f.hooks).toHaveBeenCalledTimes(mode === 'base' || mode === 'worker' ? 0 : 1);
    if (mode === 'base' || mode === 'worker') {
      const anchor = decodeInvocationAnchor(f.state.get(STREAMING_INVOCATION_STATE)!);
      const owner = await OpenedInvocation.open(anchor as never, f.deps.budget);
      expect(await owner.store.root.stat(owner.store.prefix + 'registrations')).not.toBeNull();
      // The invocation is in the sidecar, so the init script text stays the same across jobs.
      expect(await readFile(f.home + '/init.d/' + OPERATIONAL_CAPTURE_FILE, 'utf8')).toContain(
        owner.store.codec.options.invocation,
      );
      expect(await readFile(f.home + '/init.d/' + INIT_SCRIPT_FILE_NAME, 'utf8')).not.toContain(
        owner.store.codec.options.invocation,
      );
    }
  },
);

it.each([
  { stage: 'factory', cancel: true },
  { stage: 'publish', cancel: true },
  { stage: 'factory', cancel: false },
  { stage: 'publish', cancel: false },
])(
  'rejects summary $stage cancellation/lost lifetime (cancel=$cancel) after preserving owned state',
  async ({ stage, cancel }) => {
    const f = await fixture('maven'),
      controller = new AbortController();
    let current = true;
    const revoke = () => {
      if (cancel) {
        controller.abort(new Error('summary cancelled'));
      } else {
        current = false;
      }
    };
    await expect(
      runStreamingPrepare({
        ...f.deps,
        signal: controller.signal,
        assertCurrent: (): undefined => {
          if (!current) {
            throw new Error('lifetime revoked');
          }
        },
        reportSink: async () => {
          if (stage === 'factory') {
            revoke();
          }
          return {
            ...f.sink,
            publishSummary: async () => {
              if (stage === 'publish') {
                revoke();
              }
            },
          };
        },
      }),
    ).rejects.toThrow(cancel ? 'summary cancelled' : 'lifetime revoked');
    expect(f.state.get(JOB_PREPARE_FAILED_STATE)).toBe('true');
    expect(f.state.get(STREAMING_INVOCATION_STATE)).toBeTruthy();
  },
);
