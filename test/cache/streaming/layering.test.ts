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
 * Dependency-direction check for the lowest `src/cache/streaming/` layers: `codec/` imports
 * no other streaming subdirectory and `native/` imports only `codec/`. Higher layers are
 * not strictly layered yet (see `src/cache/streaming/README.md#layers`).
 */

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, it } from 'vitest';

const streamingRoot = fileURLToPath(new URL('../../../src/cache/streaming', import.meta.url));

/** Streaming subdirectories each layer may import besides itself. */
const allowed: Record<string, readonly string[]> = {
  codec: [],
  native: ['codec'],
};

it.each(Object.entries(allowed))('%s/ imports only lower streaming layers', (layer, lower) => {
  const directory = path.join(streamingRoot, layer);
  const violations = readdirSync(directory)
    .filter((name) => name.endsWith('.ts'))
    .flatMap((name) => {
      const file = path.join(directory, name);
      return [...readFileSync(file, 'utf8').matchAll(/(?:from|import\()\s*'(\.[^']*)'/g)]
        .map((match) => path.relative(streamingRoot, path.resolve(directory, match[1]!)))
        .filter((target) => !target.startsWith('..'))
        .filter((target) => {
          const top = target.split(path.sep)[0]!;
          return top !== layer && !lower.includes(top);
        })
        .map((target) => `${layer}/${name} -> ${target.split(path.sep).join('/')}`);
    });
  expect(violations).toEqual([]);
});
