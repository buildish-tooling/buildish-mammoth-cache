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
import { WorkingBudget } from '../../../../src/cache/streaming/codec/working-budget';
import {
  normalizeSegment,
  omittedPattern,
  OmittedPatterns,
} from '../../../../src/cache/streaming/observation/omitted-patterns';

const h32 = '0123456789abcdef'.repeat(2);

describe('normalizeSegment', () => {
  it.each([
    [h32, '<hash>'],
    [h32 + '-VC', '<hash>-VC'],
    [h32 + '.abi', '<hash>.abi'],
    ['da39a3ee5e6b4b0d3255bfef95601890afd80709', '<hash>'],
    ['8gcrr1xgd8zr4y1n2fg3m4wzh', '<id>'],
    ['9.9.3', '9.9.3'],
    ['gradle-9.9.3-all', 'gradle-9.9.3-all'],
    ['metadata.bin', 'metadata.bin'],
    // Too short, uppercase or embedded in a longer word: kept literally.
    ['0123456789abcde', '0123456789abcde'],
    ['0123456789ABCDEF0123', '0123456789ABCDEF0123'],
    ['0123456789abcdefx', '0123456789abcdefx'],
    // Any 20+ character run mixing letters and digits is an ID, also when it starts like a word.
    ['x' + h32, '<id>'],
    // Long words without digits, and long numbers without letters, are not IDs.
    ['abcdefghijklmnopqrstuvwxyz', 'abcdefghijklmnopqrstuvwxyz'],
  ])('%j -> %j', (segment, expected) => {
    expect(normalizeSegment(segment)).toBe(expected);
  });
});

describe('omittedPattern', () => {
  it.each([
    [
      'caches/9.9.3/kotlin-dsl/classpath-snapshots/snapshots/' + h32 + '.abi',
      'caches/9.9.3/kotlin-dsl/classpath-snapshots/snapshots/<hash>.abi',
    ],
    [
      'caches/9.9.3/kotlin-dsl/ic/' + h32 + '/ic-state/caches-jvm/jvm/kotlin/x.tab',
      'caches/9.9.3/kotlin-dsl/ic/<hash>/ic-state/...',
    ],
    [
      'caches/9.8.2/kotlin-dsl/accessors/' + h32 + '-VC/metadata.bin',
      'caches/9.8.2/kotlin-dsl/accessors/<hash>-VC/metadata.bin',
    ],
    [
      'caches/9.8.2/kotlin-dsl/accessors/.internal/gc/' + h32 + '-VC/soft.deleted',
      'caches/9.8.2/kotlin-dsl/accessors/.internal/gc/<hash>-VC/soft.deleted',
    ],
    [
      'caches/9.9.3/kotlin-dsl/classpath-snapshots/gc.properties',
      'caches/9.9.3/kotlin-dsl/classpath-snapshots/gc.properties',
    ],
  ])('%s', (path, expected) => {
    expect(omittedPattern(path)).toBe(expected);
  });

  it('caps very long patterns', () => {
    expect(omittedPattern('a/' + 'z'.repeat(2000))).toHaveLength(515);
  });
});

describe('OmittedPatterns', () => {
  it('counts files per partition and pattern, largest first', () => {
    const budget = new WorkingBudget(),
      p = new OmittedPatterns(budget);
    for (const n of ['1', '2', '3']) {
      p.add('kotlin-dsl', `caches/9.9.3/kotlin-dsl/ic/${h32.slice(0, 31)}${n}/outputs/A.class`);
    }
    p.add('kotlin-dsl', 'caches/9.9.3/kotlin-dsl/classpath-snapshots/gc.properties');
    p.add('other', 'caches/9.9.3/kotlin-dsl/classpath-snapshots/gc.properties');
    expect(p.patterns()).toEqual([
      {
        partition: 'kotlin-dsl',
        pattern: 'caches/9.9.3/kotlin-dsl/ic/<hash>/outputs/...',
        files: 3,
      },
      {
        partition: 'kotlin-dsl',
        pattern: 'caches/9.9.3/kotlin-dsl/classpath-snapshots/gc.properties',
        files: 1,
      },
      {
        partition: 'other',
        pattern: 'caches/9.9.3/kotlin-dsl/classpath-snapshots/gc.properties',
        files: 1,
      },
    ]);
    expect(p.files).toBe(5);
    expect(p.shortened).toBe(false);
    p.dispose();
    expect(budget.retained).toBe(0);
  });

  it('holds its full pattern limit within the 512 KB diagnostics budget', () => {
    const budget = new WorkingBudget(512 * 1024),
      p = new OmittedPatterns(budget);
    for (let i = 0; i < 256; i++) {
      p.add('kotlin-dsl', `caches/9.9.3/kotlin-dsl/some-new-store/entry-${i}/` + 'x'.repeat(200));
    }
    expect(p.patterns()).toHaveLength(256);
    expect(p.shortened).toBe(false);
    p.dispose();
    expect(budget.retained).toBe(0);
  });

  it('folds patterns beyond its limit while keeping exact totals', () => {
    const budget = new WorkingBudget(),
      p = new OmittedPatterns(budget, 8);
    for (let i = 0; i < 100; i++) {
      p.add('data', `caches/new-store/group${i % 10}/name${i}.bin`);
    }
    const patterns = p.patterns();
    expect(patterns.length).toBeLessThanOrEqual(8);
    expect(patterns.reduce((files, x) => files + x.files, 0)).toBe(100);
    expect(patterns.every((x) => x.pattern.endsWith('/...'))).toBe(true);
    expect(p.shortened).toBe(true);
    p.dispose();
    expect(budget.retained).toBe(0);
  });
});
