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
  createOmittedIssueUrl,
  createOmittedLogLines,
  createOmittedSummaryLines,
  type OmittedFiles,
} from '../../../../src/cache/streaming/observation/omitted-report';

const context = {
  buildTool: 'Gradle',
  runner: 'linux/x64',
  jobUrl: 'https://github.com/o/r/actions/runs/1/attempts/1',
};

function omitted(overrides: Partial<OmittedFiles> = {}): OmittedFiles {
  return {
    files: 3,
    patterns: [
      {
        partition: 'kotlin-dsl',
        pattern: 'caches/9.9.3/kotlin-dsl/classpath-snapshots/snapshots/<hash>.abi',
        files: 2,
      },
      { partition: 'kotlin-dsl', pattern: 'caches/9.9.3/kotlin-dsl/new/gc.properties', files: 1 },
    ],
    shortened: false,
    listed: ['kotlin-dsl: a', 'kotlin-dsl: b', 'kotlin-dsl: c'],
    listTruncated: false,
    partial: false,
    ...overrides,
  };
}

describe('createOmittedSummaryLines', () => {
  it('adds nothing when no file was omitted', () => {
    expect(createOmittedSummaryLines(omitted({ files: 0, patterns: [] }), context)).toEqual([]);
  });

  it('shows an alert, a collapsed pattern table and the issue link', () => {
    const markdown = createOmittedSummaryLines(omitted(), context).join('\n');
    expect(markdown).toContain('### ⚠️ Omitted cache files');
    expect(markdown).toContain('> [!WARNING]\n> 3 files were not cached');
    expect(markdown).toContain('<details><summary>Omitted file patterns (2)</summary>');
    expect(markdown).toContain(
      '| <code>kotlin\\-dsl</code> | <code>caches/9\\.9\\.3/kotlin\\-dsl/classpath\\-snapshots/snapshots/\\<hash\\>\\.abi</code> | 2 |',
    );
    expect(markdown).toContain(
      '<a href="https://github.com/buildish-tooling/buildish-mammoth-cache/issues/new?template=unsupported-cache-layout.yml&amp;',
    );
    expect(markdown).not.toContain('more pattern');
  });

  it('omits the link without job context and marks partial captures', () => {
    const markdown = createOmittedSummaryLines(omitted({ partial: true }), null).join('\n');
    expect(markdown).toContain('(partial capture)');
    expect(markdown).not.toContain('<a href');
  });

  it('keeps hostile file names inside their table cell', () => {
    const markdown = createOmittedSummaryLines(
      omitted({
        patterns: [
          { partition: 'p', pattern: 'a|b`c</code><script>x</script>*y*[z](u)', files: 1 },
        ],
      }),
      null,
    );
    const row = markdown.find((line) => line.startsWith('| <code>p'))!;
    // Three unescaped cell separators plus the outer pipes.
    expect(row.replaceAll('\\|', '').split('|')).toHaveLength(5);
    expect(row).not.toMatch(/<\/code><script>|<script>/iu);
    expect(row).toContain('\\<script\\>');
    expect(row).toContain('\\*y\\*\\[z\\]\\(u\\)');
  });

  it('limits the table to ten patterns and points to the log group', () => {
    const patterns = Array.from({ length: 25 }, (_, i) => ({
      partition: 'p',
      pattern: 'caches/x' + i,
      files: 1,
    }));
    const markdown = createOmittedSummaryLines(
      omitted({ files: 25, patterns, shortened: true }),
      null,
    );
    expect(markdown.filter((line) => line.startsWith('| <code>'))).toHaveLength(10);
    expect(markdown.join('\n')).toContain('+15 more patterns; the log group');
    expect(markdown.join('\n')).toContain('Patterns were shortened');
  });
});

describe('createOmittedIssueUrl', () => {
  it('prefills the form fields', () => {
    const url = new URL(createOmittedIssueUrl(omitted(), context));
    expect(url.origin + url.pathname).toBe(
      'https://github.com/buildish-tooling/buildish-mammoth-cache/issues/new',
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      template: 'unsupported-cache-layout.yml',
      title: 'Unsupported Gradle cache layout',
      'build-tool': 'Gradle',
      runner: 'linux/x64',
      job: context.jobUrl,
      patterns:
        'kotlin-dsl: caches/9.9.3/kotlin-dsl/classpath-snapshots/snapshots/<hash>.abi (2 files)\n' +
        'kotlin-dsl: caches/9.9.3/kotlin-dsl/new/gc.properties (1 file)',
    });
  });

  it('stays within the URL limit and counts the patterns left out', () => {
    const patterns = Array.from({ length: 200 }, (_, i) => ({
      partition: 'p',
      pattern: 'caches/' + 'x'.repeat(100) + i,
      files: 1,
    }));
    const url = createOmittedIssueUrl(omitted({ patterns }), {
      ...context,
      jobUrl: null,
      runner: null,
    });
    expect(url.length).toBeLessThanOrEqual(6100);
    const fields = new URL(url).searchParams;
    expect(fields.has('job')).toBe(false);
    expect(fields.get('patterns')).toMatch(/\n\+\d+ more patterns$/u);
  });
});

describe('createOmittedLogLines', () => {
  it('lists the files and notes a truncated list', () => {
    expect(createOmittedLogLines(omitted())).toEqual([
      'kotlin-dsl: a',
      'kotlin-dsl: b',
      'kotlin-dsl: c',
    ]);
    expect(createOmittedLogLines(omitted({ files: 10, listTruncated: true })).at(-1)).toBe(
      '7 more files not listed (bounded list); the patterns in the warning count all of them.',
    );
  });
});
