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

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const testRunsRoot = path.join(root, 'build', 'test-runs');
/** Absolute run root, set by the Vitest config and inherited by workers and child processes. */
export const testRunRootVariable = 'BUILDISH_MAMMOTH_CACHE_TEST_RUN_ROOT';
export const keepTestRunVariable = 'BUILDISH_MAMMOTH_CACHE_KEEP_TEST_RUN';
/** Opt-in for full test console output: per-file reporter, passing tests' logs, toolkit debug. */
export const testDebugVariable = 'BUILDISH_MAMMOTH_CACHE_TEST_DEBUG';
const maxAgeMilliseconds = 2 * 24 * 60 * 60 * 1000;
const runName = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-[0-9a-f]{6}$/;

/** UTC `YYYYMMDD-HHMMSS-<6 hex>`, so names sort by start time and encode their age. */
export function testRunName(now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  return stamp + '-' + randomBytes(3).toString('hex');
}

/** Removes run roots started more than two days before `now`; foreign names are left alone. */
export function pruneTestRuns(now = new Date(), directory = testRunsRoot) {
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') {
      return;
    }
    throw error;
  }
  for (const entry of entries) {
    const match = entry.isDirectory() && runName.exec(entry.name);
    if (!match) {
      continue;
    }
    const [, year, month, day, hour, minute, second] = match.map(Number);
    const started = Date.UTC(year, month - 1, day, hour, minute, second);
    if (now.getTime() - started > maxAgeMilliseconds) {
      fs.rmSync(path.join(directory, entry.name), { recursive: true, force: true });
    }
  }
}

/** Creates this Vitest invocation's run root after pruning stale ones, and exports it. */
export function prepareTestRunRoot(now = new Date()) {
  pruneTestRuns(now);
  const directory = path.join(testRunsRoot, testRunName(now));
  fs.mkdirSync(directory, { recursive: true });
  process.env[testRunRootVariable] = directory;
  return directory;
}
