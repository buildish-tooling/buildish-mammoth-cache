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

import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';
import { pruneTestRuns, testRunName } from '../scripts/test-run-root.mjs';
import { testRunRoot, testTempDir } from './support/test-run-root';

it('names runs by UTC start time plus a random suffix', () => {
  const now = new Date('2026-11-29T07:05:09.123Z');
  expect(testRunName(now)).toMatch(/^20261129-070509-[0-9a-f]{6}$/);
  expect(testRunName(now)).not.toBe(testRunName(now));
});

it('prunes only run roots started more than two days ago', async () => {
  const directory = await testTempDir('test-runs-');
  const names = [
    '20261127-070000-aaaaaa', // 2 days + 1 hour old
    '20261127-090000-bbbbbb', // 1 day 23 hours old
    '20261129-070000-cccccc',
    '20200101-000000-notrun', // not a run name
  ];
  for (const name of names) {
    await mkdir(path.join(directory, name, 'nested'), { recursive: true });
  }
  await writeFile(path.join(directory, '20200101-000000-dddddd'), 'a file, not a run root');
  pruneTestRuns(new Date('2026-11-29T08:00:00Z'), directory);
  expect((await readdir(directory)).sort()).toEqual([
    '20200101-000000-dddddd',
    '20200101-000000-notrun',
    '20261127-090000-bbbbbb',
    '20261129-070000-cccccc',
  ]);
  pruneTestRuns(new Date(), path.join(directory, 'missing'));
});

it('creates test directories inside the run root', async () => {
  expect(path.dirname(await testTempDir('inside-'))).toBe(testRunRoot());
});
