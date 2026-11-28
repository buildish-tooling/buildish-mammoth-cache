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
 * Groups omitted cache files into path patterns with exact counts, so a report shows every kind
 * of omitted file instead of a sample. Diagnostics only: patterns never influence what is
 * cached, so a wrong guess only changes the grouping.
 */

import type { WorkingBudget } from '../codec/working-budget';

// Gradle keys (32), SHA-1 (40) and SHA-256 (64) directory and file names.
const hash = /(?<![0-9a-z])[0-9a-f]{16,}(?![0-9a-z])/gu;
// Generated mixed IDs such as wrapper distribution directories (`8gcrr1xgd8zr4y1n2fg3m4wzh`).
const id = /(?<![0-9a-z])(?=[0-9a-z]*[0-9])(?=[0-9a-z]*[a-z])[0-9a-z]{20,}(?![0-9a-z])/gu;
const placeholder = /<(?:hash|id)>/u;
const MORE = '...';
const MAX_PATTERN_LENGTH = 512;

/** One path segment with generated identifiers replaced by `<hash>` or `<id>`. */
export function normalizeSegment(segment: string): string {
  return segment.replace(hash, '<hash>').replace(id, '<id>');
}

/**
 * The pattern of a managed-root-relative path. Below the first directory that contains a
 * placeholder, one more level is kept, which shows an entry's layout (`ic/<hash>/outputs/...`).
 * File names stay literal apart from their placeholders.
 */
export function omittedPattern(path: string): string {
  const parts = path.split('/').map(normalizeSegment);
  const entry = parts.findIndex((p, i) => i < parts.length - 1 && placeholder.test(p));
  const pattern =
    entry >= 0 && parts.length > entry + 2
      ? [...parts.slice(0, entry + 2), MORE].join('/')
      : parts.join('/');
  return pattern.length > MAX_PATTERN_LENGTH
    ? pattern.slice(0, MAX_PATTERN_LENGTH) + MORE
    : pattern;
}

/** Drops one trailing segment, keeping a `...` marker for the removed depth. */
function fold(pattern: string): string {
  const parts = pattern.split('/');
  if (parts[parts.length - 1] === MORE) {
    parts.pop();
  }
  return parts.length > 1 ? [...parts.slice(0, -1), MORE].join('/') : MORE;
}

export interface OmittedPattern {
  readonly partition: string;
  readonly pattern: string;
  readonly files: number;
}

/**
 * A bounded pattern → count map. When it exceeds `limit` distinct patterns, every pattern is
 * shortened by one segment and counts are merged, until at most half the limit remain. Later
 * files are shortened to the same depth, so all patterns keep one level of detail. Totals stay
 * exact; only the detail shrinks.
 */
export class OmittedPatterns {
  private readonly counts = new Map<string, number>();
  private readonly charges = new Map<string, number>();
  private folded = false;
  private folds = 0;
  private total = 0;

  constructor(
    private readonly budget: WorkingBudget,
    private readonly limit = 256,
  ) {}

  add(partition: string, path: string) {
    this.total++;
    let pattern = omittedPattern(path);
    for (let i = 0; i < this.folds; i++) {
      pattern = fold(pattern);
    }
    this.count(partition + '\0' + pattern, 1);
    if (this.counts.size > this.limit) {
      this.folded = true;
      while (this.counts.size > this.limit / 2) {
        this.folds++;
        const entries = [...this.counts];
        this.clear();
        for (const [key, files] of entries) {
          const split = key.indexOf('\0');
          this.count(key.slice(0, split + 1) + fold(key.slice(split + 1)), files);
        }
        if (entries.length === this.counts.size) {
          break;
        }
      }
    }
  }

  private count(key: string, files: number) {
    let current = this.counts.get(key);
    if (current === undefined) {
      // Charged at about its in-memory size (UTF-16 plus map entry overhead).
      const charge = 64 + 2 * key.length;
      if (this.budget.tryRetainNames(charge)) {
        this.charges.set(key, charge);
      } else {
        // Diagnostics never fail the operation: count the file under the partition's catch-all
        // pattern, which holds no budget and exists at most once per partition.
        this.folded = true;
        key = key.slice(0, key.indexOf('\0') + 1) + MORE;
        current = this.counts.get(key);
      }
    }
    this.counts.set(key, (current ?? 0) + files);
  }

  private clear() {
    for (const charge of this.charges.values()) {
      this.budget.release(charge);
    }
    this.charges.clear();
    this.counts.clear();
  }

  /** All omitted files, including those in folded patterns. */
  get files() {
    return this.total;
  }

  /** Whether patterns were shortened to stay within the limit. */
  get shortened() {
    return this.folded;
  }

  /** Patterns by descending file count, then partition and pattern. */
  patterns(): OmittedPattern[] {
    return [...this.counts]
      .map(([key, files]) => {
        const split = key.indexOf('\0');
        return { partition: key.slice(0, split), pattern: key.slice(split + 1), files };
      })
      .sort(
        (a, b) =>
          b.files - a.files ||
          (a.partition < b.partition ? -1 : a.partition > b.partition ? 1 : 0) ||
          (a.pattern < b.pattern ? -1 : a.pattern > b.pattern ? 1 : 0),
      );
  }

  dispose() {
    this.clear();
  }
}
