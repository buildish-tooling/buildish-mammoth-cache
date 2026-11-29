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
 * Removes the run root after a passing run and keeps it, with its path printed, after a failing
 * one. Also fails the run when cache metadata (`.mammoth.<sha256>`, written next to a managed
 * root) appears directly in `build/`, i.e. a test created a cache root outside the run root.
 */

import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type { TestProject } from 'vitest/node';
import { keepTestRunVariable, testRunRootVariable } from '../../scripts/test-run-root.mjs';

const buildRoot = path.resolve('build');

async function strayMetadata() {
  try {
    return new Set((await readdir(buildRoot)).filter((name) => name.startsWith('.mammoth.')));
  } catch {
    return new Set<string>();
  }
}

export default async function setup(project: TestProject) {
  const before = await strayMetadata();
  return async () => {
    const root = process.env[testRunRootVariable];
    // `state` is the Vitest instance's result store; teardown runs after every test finished.
    const failed =
      project.vitest.state.getCountOfFailedTests() > 0 ||
      project.vitest.state.getUnhandledErrors().length > 0;
    const stray = [...(await strayMetadata())].filter((name) => !before.has(name));
    if (root) {
      if (failed || stray.length || process.env[keepTestRunVariable] === '1') {
        process.stdout.write(`\nTest run root preserved at: ${root}\n`);
      } else {
        await rm(root, { recursive: true, force: true });
      }
    }
    if (stray.length) {
      throw new Error(
        `Tests left cache metadata directly in ${buildRoot}: ${stray.join(', ')}. ` +
          'Create cache roots with testTempDir() so their metadata stays inside the run root.',
      );
    }
  };
}
