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

import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { MAVEN_TRANSIENT_CACHE_EXCLUDE_GLOBS } from '../../src/cache/maven-repository';
import { LAYOUT_SURFACES, type LayoutSurface } from '../../src/cache/unit-surfaces';
import { unitKindSchema } from '../../src/cache/streaming/codec/schema';

// A partition's compatibility key holds the layout version of every surface it can reach, and
// readers skip partitions whose key differs from theirs. So a change to a surface's
// classification must bump its `layoutVersion`, or older readers would meet content they don't
// understand. Add the new version's fingerprint; never edit a released entry.
const LAYOUTS: Record<string, Record<number, string>> = {
  'gradle-transforms': { 1: 'd603da9304f94ba83a05d1fcbaaf08ad459b3480d2a585b43e2e225068fc45f7' },
  'gradle-groovy-dsl': { 1: '240801a29c283499be86104fead1333a27ca5fdbca04322e075f6395495ac40c' },
  'gradle-kotlin-dsl': { 1: '96e0a61c83ce1c5877c8917597de024aac594b79bfeb9d26d43b5bd765b441a2' },
  'gradle-dependencies-accessors': {
    1: '7285e998f95c7ac20635b016f4da74129f23dc09c0974fa9baef1fdcb351866a',
  },
  'gradle-zinc': { 1: '95aba9aad57ae3861aed77945ca315b6614009e11a48850b1c817eabfb674d45' },
  'maven-repository': { 1: '7f666b03917d9bfbf0d5cf5a32ea71f39f0603a256e8d7fb6ee22fd4293f0c23' },
};

function fingerprint(surface: LayoutSurface) {
  const layout =
    surface.surface === 'maven-repository'
      ? { ...surface, excludes: MAVEN_TRANSIENT_CACHE_EXCLUDE_GLOBS }
      : surface;
  return createHash('sha256')
    .update(JSON.stringify(layout, (key, value) => (key === 'layoutVersion' ? undefined : value)))
    .digest('hex');
}

it.each(
  Object.values(LAYOUT_SURFACES)
    .flat()
    .map((s) => [s.surface, s] as const),
)('bumps the layout version of %s whenever its layout changes', (name, surface) => {
  expect(fingerprint(surface)).toBe(LAYOUTS[name]?.[surface.layoutVersion]);
});

it('assigns every unit kind to a surface', () => {
  expect(unitKindSchema.options).toEqual([
    'maven-directory',
    ...LAYOUT_SURFACES.gradle.flatMap((s) =>
      'kinds' in s ? (s.kinds as readonly { kind: string }[]).map((k) => k.kind) : [],
    ),
  ]);
});
