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

import { expect, it } from 'vitest';
import { createCacheGlobMatcher } from '../../src/cache/glob';

// The previous matcher: every non-globstar segment compiled to an anchored regex.
function reference(patterns: readonly string[]) {
  const compiled = patterns.map((pattern) =>
    pattern
      .split('/')
      .map((segment) =>
        segment === '**'
          ? ('globstar' as const)
          : new RegExp(
              `^${segment.replaceAll(/([.+^${}()|[\]\\])/g, '\\$1').replaceAll('*', '[^/]*')}$`,
              'u',
            ),
      ),
  );
  const match = (
    path: string[],
    pattern: (RegExp | 'globstar')[],
    d: boolean,
    i = 0,
    j = 0,
  ): boolean => {
    if (d && i === path.length) {
      return j < pattern.length;
    }
    if (j === pattern.length) {
      return i === path.length;
    }
    const segment = pattern[j];
    if (segment === 'globstar') {
      if (d) {
        return true;
      }
      for (let k = i; k <= path.length; k++) {
        if (match(path, pattern, d, k, j + 1)) {
          return true;
        }
      }
      return false;
    }
    return i < path.length && segment.test(path[i]) && match(path, pattern, d, i + 1, j + 1);
  };
  return (name: string, scope: 'exact' | 'descendants' | 'subtree' = 'exact') =>
    compiled.some(
      (pattern) =>
        (scope !== 'subtree' || pattern.at(-1) === 'globstar') &&
        match(name.split('/'), pattern, scope === 'descendants'),
    );
}

it('matches literal segments exactly like the regex matcher', () => {
  const patterns = [
    'caches/modules-2/**',
    'caches/*/kotlin-dsl/**',
    'a.b/c+d/**',
    'x$/(y)|z/[w]',
    'q?/r',
    'wrapper/dists/*/*/*.zip',
    '**/gc.properties',
    'notifications',
  ];
  const paths = [
    '',
    'caches',
    'caches/modules-2',
    'caches/modules-2/files-2.1/a/b.jar',
    'caches/8.14/kotlin-dsl/x',
    'caches/8.14/kotlin-dsl',
    'a.b/c+d',
    'a.b/c+d/e',
    'aXb/c+d/e',
    'a.b/ccd/e',
    'x$/(y)|z/[w]',
    'x/(y)|z/[w]',
    'x$/y/[w]',
    'q?/r',
    'q/r',
    '/r',
    'qq/r',
    'wrapper/dists/gradle-9/abc/gradle-9.zip',
    'wrapper/dists/gradle-9/abc/gradle-9.zip/x',
    'deep/a/gc.properties',
    'gc.properties',
    'notifications',
    'notifications/x',
  ];
  for (const set of [patterns, ...patterns.map((p) => [p])]) {
    const fast = createCacheGlobMatcher(set),
      slow = reference(set);
    for (const path of paths) {
      for (const scope of ['exact', 'descendants', 'subtree'] as const) {
        const expected = slow(path, scope);
        expect(fast(path, scope), `${set.join(',')} ${path} ${scope}`).toBe(expected);
        expect(fast.segments(path.split('/'), scope)).toBe(expected);
      }
    }
  }
});
