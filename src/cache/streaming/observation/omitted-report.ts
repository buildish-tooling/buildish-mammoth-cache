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
 * Omitted-file reports for the job: the full list as a log group, and a job-summary section
 * with the largest patterns and a link to a prefilled upstream issue form. Diagnostics only.
 */

import { createHtmlLink, escapeSummaryText } from '../../../util/html';
import type { OmittedPattern } from './omitted-patterns';

/** What a capture omitted, from `PartitionSummaries.omitted()`. */
export interface OmittedFiles {
  readonly files: number;
  readonly patterns: readonly OmittedPattern[];
  readonly shortened: boolean;
  readonly listed: readonly string[];
  readonly listTruncated: boolean;
  readonly partial: boolean;
}

/** Job facts prefilled into the issue form. */
export interface OmittedIssueContext {
  readonly buildTool: string;
  readonly runner: string | null;
  readonly jobUrl: string | null;
}

export const OMITTED_LOG_GROUP = 'Mammoth omitted cache files';
const ISSUE_FORM =
  'https://github.com/buildish-tooling/buildish-mammoth-cache/issues/new?template=unsupported-cache-layout.yml';
const SUMMARY_PATTERNS = 10;
const ISSUE_URL_LIMIT = 6000;

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

/** One line per listed file, and a note when the list stopped early. */
export function createOmittedLogLines(omitted: OmittedFiles): string[] {
  const lines = [...omitted.listed];
  if (omitted.listTruncated) {
    lines.push(
      `${plural(omitted.files - omitted.listed.length, 'more file')} not listed (bounded list); the patterns in the warning count all of them.`,
    );
  }
  return lines;
}

function patternLine(p: OmittedPattern) {
  return `${p.partition}: ${p.pattern} (${plural(p.files, 'file')})`;
}

/** The upstream issue form with this job's facts and as many patterns as fit the URL limit. */
export function createOmittedIssueUrl(omitted: OmittedFiles, context: OmittedIssueContext) {
  const parameters = (patterns: string) =>
    new URLSearchParams({
      title: `Unsupported ${context.buildTool} cache layout`,
      'build-tool': context.buildTool,
      ...(context.runner ? { runner: context.runner } : {}),
      ...(context.jobUrl ? { job: context.jobUrl } : {}),
      patterns,
    }).toString();
  const lines: string[] = [];
  for (const p of omitted.patterns) {
    const next = [...lines, patternLine(p)].join('\n');
    if (ISSUE_FORM.length + 1 + parameters(next).length > ISSUE_URL_LIMIT) {
      break;
    }
    lines.push(patternLine(p));
  }
  if (lines.length < omitted.patterns.length) {
    lines.push(`+${plural(omitted.patterns.length - lines.length, 'more pattern')}`);
  }
  return ISSUE_FORM + '&' + parameters(lines.join('\n'));
}

function cell(text: string) {
  return '<code>' + escapeSummaryText(text) + '</code>';
}

/** Job-summary Markdown, or nothing when no file was omitted. */
export function createOmittedSummaryLines(
  omitted: OmittedFiles,
  context: OmittedIssueContext | null,
): string[] {
  if (!omitted.files) {
    return [];
  }
  const shown = omitted.patterns.slice(0, SUMMARY_PATTERNS),
    scope = omitted.partial ? ' (partial capture)' : '';
  const lines = [
    '### ⚠️ Omitted cache files',
    '',
    '> [!WARNING]',
    `> ${plural(omitted.files, 'file')} ${omitted.files === 1 ? 'was' : 'were'} not cached because Mammoth does not recognize their cache layout${scope}. The build regenerates them; a newer Mammoth release may support them.`,
    '',
    `<details><summary>Omitted file patterns (${omitted.patterns.length})</summary>`,
    '',
    '| Partition | Pattern | Files |',
    '| --- | --- | ---: |',
    ...shown.map((p) => `| ${cell(p.partition)} | ${cell(p.pattern)} | ${p.files} |`),
    '',
  ];
  if (omitted.patterns.length > shown.length) {
    lines.push(
      `+${plural(omitted.patterns.length - shown.length, 'more pattern')}; the log group "${OMITTED_LOG_GROUP}" lists the files.`,
      '',
    );
  }
  if (omitted.shortened) {
    lines.push('Patterns were shortened to stay bounded; counts are exact.', '');
  }
  lines.push('</details>', '');
  if (context) {
    lines.push(
      `${createHtmlLink(createOmittedIssueUrl(omitted, context), 'Report this layout')} to the Mammoth maintainers. The form is prefilled with the patterns and a link to this job; review it and remove anything private before submitting.`,
    );
  }
  return lines;
}
