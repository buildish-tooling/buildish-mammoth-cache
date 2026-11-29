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
 * The real @actions toolkit writes `::debug::` workflow commands and `[command]` echoes straight
 * to the worker's stdout, bypassing Vitest's console capture. A runner hides debug lines unless
 * step debugging is on; this setup file does the same for local and CI test runs. Opt in with
 * BUILDISH_MAMMOTH_CACHE_TEST_DEBUG=1 (`make ... VERBOSE=1`) or RUNNER_DEBUG=1.
 */

import { testDebugVariable } from '../../scripts/test-run-root.mjs';

const debug = process.env[testDebugVariable] === '1' || process.env.RUNNER_DEBUG === '1';
const noise = /^(?:::debug::|\[command\])/;
const containsNoise = /^(?:::debug::|\[command\])/m;

if (!debug) {
  const write = process.stdout.write.bind(process.stdout) as (...args: unknown[]) => boolean;
  process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
    if (typeof chunk !== 'string' || !containsNoise.test(chunk)) {
      return write(chunk, ...rest);
    }
    const kept = chunk
      .split(/(?<=\n)/)
      .filter((line) => !noise.test(line))
      .join('');
    if (kept) {
      return write(kept, ...rest);
    }
    const callback = rest.find((value) => typeof value === 'function') as (() => void) | undefined;
    callback?.();
    return true;
  }) as typeof process.stdout.write;
}
