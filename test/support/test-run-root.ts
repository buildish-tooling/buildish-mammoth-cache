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

import { mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { testDebugVariable, testRunRootVariable } from '../../scripts/test-run-root.mjs';

/** This Vitest invocation's `build/test-runs/<run>` directory (see vitest.config.ts). */
export function testRunRoot(): string {
  const root = process.env[testRunRootVariable];
  if (!root) {
    throw new Error(`${testRunRootVariable} is unset; run tests through vitest.config.ts.`);
  }
  return root;
}

/** Path of a fixed-name output (e.g. an operation-count ledger) inside the run root. */
export function testRunPath(name: string): string {
  return path.join(testRunRoot(), name);
}

/**
 * New unique directory inside the run root. Cache roots created here keep their sibling
 * `.mammoth.<sha256>` metadata inside the run root as well.
 */
export function testTempDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(testRunRoot(), prefix));
}

/** Writes diagnostic output (e.g. operation costs) only with BUILDISH_MAMMOTH_CACHE_TEST_DEBUG=1. */
export function testDebugLine(line: string): void {
  if (process.env[testDebugVariable] === '1') {
    process.stdout.write(line + '\n');
  }
}
