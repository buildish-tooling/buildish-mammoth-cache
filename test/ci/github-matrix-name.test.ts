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

import { describe, expect, it } from 'vitest';

import { createGitHubContext } from '../../src/ci/github';
import { deriveMatrixJobName } from '../../src/ci/github/matrix-name';

describe('matrix cell job names', () => {
  it.each([
    ['no matrix', 'null', '1'],
    ['a single cell', '{"java":"21"}', '1'],
    ['a missing job total', '{"java":"21"}', ''],
    ['malformed JSON', '{"java":', '2'],
    ['an empty matrix', '{}', '2'],
    ['an array', '["21"]', '2'],
  ])('keeps the job ID for %s', (_name, matrix, total) => {
    expect(deriveMatrixJobName('build', matrix, total)).toBeNull();
  });

  it('joins sanitized values in sorted key order', () => {
    const name = deriveMatrixJobName('build', '{"os":"Ubuntu Latest","java":"21"}', '4');
    expect(name).toBe('build-21-ubuntu-latest');
    expect(deriveMatrixJobName('build', '{"java":"21","os":"Ubuntu Latest"}', '4')).toBe(name);
    expect(deriveMatrixJobName('build', '{"jdk":17,"fast":true}', '2')).toBe('build-true-17');
  });

  it('hashes structured, unusable and very long values', () => {
    const structured = deriveMatrixJobName('build', '{"cfg":{"a":1}}', '2');
    expect(structured).toMatch(/^build-[a-f0-9]{12}$/);
    expect(deriveMatrixJobName('build', '{"cfg":{"a":2}}', '2')).not.toBe(structured);
    expect(deriveMatrixJobName('build', '{"x":"--"}', '2')).toMatch(/^build-[a-f0-9]{12}$/);
    expect(deriveMatrixJobName('build', JSON.stringify({ x: 'v'.repeat(200) }), '2')).toMatch(
      /^build-[a-f0-9]{12}$/,
    );
  });

  it('applies derived names and job results in the GitHub context', () => {
    const env = { GITHUB_EVENT_NAME: 'push', GITHUB_JOB: 'build' };
    const options = {
      env,
      eventPayload: {},
      githubMatrixInput: '{"java":"25"}',
      githubJobTotalInput: '2',
      githubNeedsInput:
        '{"build":{"result":"success","outputs":{}},"lint":{"result":"skipped","outputs":{}}}',
    };
    const context = createGitHubContext(options);
    expect(context.jobName).toBe('build-25');
    expect(context.upstreamJobResults).toEqual({ build: 'success', lint: 'skipped' });
    expect(createGitHubContext({ ...options, githubJobNameInput: 'custom' }).jobName).toBe(
      'custom',
    );
    expect(createGitHubContext({ env, eventPayload: {} })).toMatchObject({
      jobName: 'build',
      upstreamJobResults: null,
    });
    expect(
      createGitHubContext({ ...options, githubNeedsInput: 'not json' }).upstreamJobResults,
    ).toBeNull();
  });
});
