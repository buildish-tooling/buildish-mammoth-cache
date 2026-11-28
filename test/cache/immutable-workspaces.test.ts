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
import {
  isWorkspaceCachePath,
  workspaceKind,
  workspaceRoot,
} from '../../src/cache/immutable-workspaces';

const accessors = 'caches/9.8.1/kotlin-dsl/accessors/' + 'a'.repeat(32);

it.each([
  ['', 'kotlin-accessor-directories'],
  ['-PS', 'kotlin-plugin-spec-accessors'],
  ['-VC', 'kotlin-version-catalog-accessors'],
])('recognizes Kotlin DSL accessor roots with suffix %j', (suffix, kind) => {
  const root = accessors + suffix;
  expect(workspaceRoot(root + '/classes/org/A.class')).toBe(root);
  expect(workspaceRoot(root)).toBe(root);
  expect(workspaceKind(root)).toBe(kind);
});

it('keeps JAR-form accessors distinct from directory-form accessors', () => {
  expect(workspaceKind(accessors, [accessors + '/classes.jar'])).toBe('kotlin-accessor-jars');
});

it.each(['-XY', '-ps', '-vc', '-VCX', '-VC-PS', '_VC'])(
  'rejects unknown accessor suffix %j',
  (suffix) => {
    expect(workspaceRoot(accessors + suffix + '/metadata.bin')).toBeNull();
  },
);

it('recognizes Kotlin DSL incremental-compilation entries as units', () => {
  const root = 'caches/9.9.3/kotlin-dsl/ic/' + 'a'.repeat(32);
  expect(workspaceRoot(root + '/ic-state/caches-jvm/jvm/x.tab')).toBe(root);
  expect(workspaceKind(root)).toBe('kotlin-incremental-compilation');
  expect(workspaceRoot('caches/9.9.3/kotlin-dsl/ic/cache.bin')).toBeNull();
  expect(isWorkspaceCachePath('caches/9.9.3/kotlin-dsl/ic/cache.bin')).toBe(true);
});

it('treats Kotlin DSL classpath snapshots as ordinary files', () => {
  const file = 'caches/9.9.3/kotlin-dsl/classpath-snapshots/snapshots/' + 'a'.repeat(32) + '.abi';
  expect(workspaceRoot(file)).toBeNull();
  expect(isWorkspaceCachePath(file)).toBe(false);
  expect(isWorkspaceCachePath('caches/9.9.3/kotlin-dsl/classpath-snapshots')).toBe(false);
  expect(isWorkspaceCachePath('caches/9.9.3/kotlin-dsl/classpath-snapshots-x/a')).toBe(true);
});
