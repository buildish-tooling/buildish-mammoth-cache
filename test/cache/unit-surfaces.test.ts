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
import {
  GRADLE_UNIT_SURFACES,
  gradleUnitKind,
  reachableSurfaces,
  UNIT_KIND_NAMES,
  UNIT_MARKER_NAMES,
  unitKindMarkers,
  WORKSPACE_ROOT_PATTERN,
  WORKSPACE_SURFACE_PATTERN,
} from '../../src/cache/unit-surfaces';

const h = 'a'.repeat(32);
const example: Record<string, string> = {
  'artifact-transform': 'caches/transforms-4/' + h,
  groovy: 'caches/9.9.3/groovy-dsl/' + h,
  'kotlin-script': 'caches/9.9.3/kotlin-dsl/scripts/' + h,
  'kotlin-accessor-jars': 'caches/9.9.3/kotlin-dsl/accessors/' + h,
  'kotlin-accessor-directories': 'caches/9.9.3/kotlin-dsl/accessors/' + h,
  'kotlin-plugin-spec-accessors': 'caches/9.9.3/kotlin-dsl/accessors/' + h + '-PS',
  'kotlin-version-catalog-accessors': 'caches/9.9.3/kotlin-dsl/accessors/' + h + '-VC',
  'kotlin-incremental-compilation': 'caches/9.9.3/kotlin-dsl/ic/' + h,
  'version-catalog-accessors': 'caches/9.9.3/dependencies-accessors/' + 'b'.repeat(40),
  'zinc-compiler-bridge': 'caches/8.14.6/zinc-1.10.4_2.13.17_21',
};

describe('unit-surface table', () => {
  it('names each kind once, Maven first', () => {
    expect(UNIT_KIND_NAMES[0]).toBe('maven-directory');
    expect(new Set(UNIT_KIND_NAMES).size).toBe(UNIT_KIND_NAMES.length);
    expect(new Set(GRADLE_UNIT_SURFACES.map((s) => s.surface)).size).toBe(
      GRADLE_UNIT_SURFACES.length,
    );
  });

  it.each(Object.entries(example))('recognizes a %s root inside its surface', (kind, root) => {
    const surface = GRADLE_UNIT_SURFACES.find((s) =>
      s.kinds.some((k: { kind: string }) => k.kind === kind),
    )!;
    // A namespace with `*` in its last segment (`zinc-*`) is itself the unit root.
    expect(
      surface.namespaces.some((n: string) =>
        new RegExp(
          '^' +
            n
              .split('/')
              .map((s) =>
                s === '<version>'
                  ? '[0-9][^/]*'
                  : s.replace(/[.+?^${}()|[\]\\]/gu, '\\$&').replaceAll('*', '[^/]+'),
              )
              .join('/') +
            '(?:/|$)',
          'u',
        ).test(root),
      ),
    ).toBe(true);
    expect(WORKSPACE_SURFACE_PATTERN.test(root)).toBe(true);
    expect(WORKSPACE_ROOT_PATTERN.exec(root + '/x')?.[1]).toBe(root);
    const files = kind === 'kotlin-accessor-jars' ? [root + '/classes.jar'] : [];
    expect(gradleUnitKind(root, files)).toBe(kind);
  });

  it('covers every Gradle kind with an example', () => {
    expect(Object.keys(example).sort()).toEqual(UNIT_KIND_NAMES.slice(1).sort());
  });

  it('keeps ordinary children outside the surfaces', () => {
    expect(
      WORKSPACE_SURFACE_PATTERN.test('caches/9.9.3/kotlin-dsl/classpath-snapshots/snapshots/x.abi'),
    ).toBe(false);
    expect(WORKSPACE_SURFACE_PATTERN.test('caches/9.9.3/kotlin-dsl/classpath-snapshotsX/y')).toBe(
      true,
    );
  });

  it('collects every marker for capture', () => {
    for (const kind of UNIT_KIND_NAMES) {
      const { files, directories } = unitKindMarkers(kind);
      for (const marker of [...files, ...directories]) {
        expect(UNIT_MARKER_NAMES.has(marker), kind + ': ' + marker).toBe(true);
      }
    }
  });
});

it('reaches only the cache surfaces of each built-in partition glob', () => {
  const gradle = {
    'caches/modules-2/files-2.1/**': [],
    'caches/jars-*/**': [],
    'caches/modules-2/metadata-*/**': [],
    'caches/build-cache-*/**': [],
    'wrapper/dists/**': [],
    'caches/*/transforms/**': ['gradle-transforms'],
    'caches/*/groovy-dsl/**': ['gradle-transforms', 'gradle-groovy-dsl'],
    'caches/*/kotlin-dsl/**': ['gradle-transforms', 'gradle-kotlin-dsl'],
    'caches/modules-2/resources-*/**': [],
    'caches/*/dependencies-accessors/**': ['gradle-transforms', 'gradle-dependencies-accessors'],
    'caches/*/zinc-*/**': ['gradle-transforms', 'gradle-zinc'],
    '**': [
      'gradle-transforms',
      'gradle-groovy-dsl',
      'gradle-kotlin-dsl',
      'gradle-dependencies-accessors',
      'gradle-zinc',
    ],
  };
  for (const [glob, surfaces] of Object.entries(gradle)) {
    expect(
      reachableSurfaces('gradle', [glob]).map(([s]) => s),
      glob,
    ).toEqual(surfaces);
  }
  expect(reachableSurfaces('maven', ['repository/**'])).toEqual([['maven-repository', 1]]);
  expect(reachableSurfaces('maven', ['wrapper/dists/**'])).toEqual([]);
});
