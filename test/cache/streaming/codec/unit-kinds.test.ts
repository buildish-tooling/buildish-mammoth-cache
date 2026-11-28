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
import { unitKindSchema } from '../../../../src/cache/streaming/codec/schema';
import { CACHE_SCHEMA_VERSION } from '../../../../src/config/types';

// Readers reject unit kinds they don't know, and a model with user `excludes` overrides can
// stay unchanged, so only a schema bump keeps older readers away from a new kind. Add an
// entry for the new schema version; never edit an entry that has been released.
const UNIT_KINDS_BY_SCHEMA_VERSION: Record<number, readonly string[]> = {
  9: [
    'maven-directory',
    'artifact-transform',
    'groovy',
    'kotlin-script',
    'kotlin-accessor-jars',
    'kotlin-accessor-directories',
    'kotlin-plugin-spec-accessors',
    'kotlin-version-catalog-accessors',
  ],
  10: [
    'maven-directory',
    'artifact-transform',
    'groovy',
    'kotlin-script',
    'kotlin-accessor-jars',
    'kotlin-accessor-directories',
    'kotlin-plugin-spec-accessors',
    'kotlin-version-catalog-accessors',
    'kotlin-incremental-compilation',
  ],
};

it('changes the cache schema version whenever the unit kinds change', () => {
  expect(unitKindSchema.options).toEqual(UNIT_KINDS_BY_SCHEMA_VERSION[CACHE_SCHEMA_VERSION]);
});
