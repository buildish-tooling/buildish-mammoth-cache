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
import { z } from 'zod';
import {
  componentSchema,
  filePathSchema,
  parseComponent,
  parseFilePath,
  parsePath,
  parseRelativePath,
  pathSchema,
  relativePathSchema,
  textSchema,
} from '../../../../src/cache/streaming/codec/schema';
import { isCacheMetadataPath } from '../../../../src/cache/metadata-paths';

// The previous definitions, which validated every segment with a nested zod parse.
const referenceComponent = textSchema
  .min(1)
  .refine((v) => v !== '.' && v !== '..' && !/[\\/\0]/.test(v) && !/^[a-zA-Z]:/.test(v));
const referenceRelative = textSchema.refine(
  (v) =>
    Buffer.byteLength(v) <= 16384 &&
    (v === '' || v.split('/').every((p) => referenceComponent.safeParse(p).success)),
);
const referencePath = referenceRelative.refine((v) => !isCacheMetadataPath(v));
const referenceFile = referencePath.refine((v) => v.length > 0);

const lone = '\ud800',
  pair = '😀';
const corpus: unknown[] = [
  '',
  'a',
  'a/b',
  'a/b/c.jar',
  '/a',
  'a/',
  'a//b',
  '.',
  '..',
  'a/./b',
  'a/../b',
  '...',
  'a\\b',
  'C:',
  'C:x',
  'a/C:x',
  'a/1:x',
  'a\0b',
  lone,
  'a/' + lone,
  lone + '/a',
  pair,
  'a/' + pair + '/b',
  pair.slice(1) + '/' + pair.slice(0, 1),
  'ä/ö',
  '.mammoth',
  '.mammoth/v1/x',
  'caches/.mammoth',
  'x'.repeat(16384),
  'x'.repeat(16385),
  'ä'.repeat(8192),
  'ä'.repeat(8192) + 'x',
  'a/'.repeat(5000) + 'a',
  ' ',
  'a b/c ',
  1,
  null,
  undefined,
  ['a'],
];
// Random short paths over the characters the rules care about.
const alphabet = ['a', 'Z', '.', '/', '\\', '\0', ':', ' ', 'ä', lone, pair, '@', '[', '{'];
let seed = 7;
for (let i = 0; i < 20000; i++) {
  let v = '';
  for (let n = i % 9; n > 0; n--) {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    v += alphabet[seed % alphabet.length];
  }
  corpus.push(v);
}

it.each([
  ['component', componentSchema, referenceComponent, parseComponent],
  ['relative path', relativePathSchema, referenceRelative, parseRelativePath],
  ['path', pathSchema, referencePath, parsePath],
  ['file path', filePathSchema, referenceFile, parseFilePath],
] as const)('accepts exactly what the nested %s schema accepted', (_, schema, reference, parse) => {
  for (const value of corpus) {
    const expected = reference.safeParse(value).success;
    expect(schema.safeParse(value).success, JSON.stringify(value)).toBe(expected);
    if (typeof value !== 'string') {
      continue;
    }
    if (expected) {
      expect(parse(value)).toBe(value);
    } else {
      expect(() => parse(value), JSON.stringify(value)).toThrow(z.ZodError);
    }
  }
});
