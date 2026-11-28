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
 * Drift check for the source code map: every `src/` directory carries a `README.md`
 * that names each of its `.ts` files, and relative Markdown links and `docs/...md`
 * references in sources and READMEs resolve to existing files and headings.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));
const sourceRoot = path.join(repositoryRoot, 'src');

function sourceDirectories(directory: string): string[] {
  const children = readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => sourceDirectories(path.join(directory, entry.name)));
  return [directory, ...children];
}

const directories = sourceDirectories(sourceRoot);

function relative(file: string): string {
  return path.relative(repositoryRoot, file).split(path.sep).join('/');
}

/** GitHub-style heading anchor; sufficient for the plain headings used in `docs/`. */
function slug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]/gu, '')
    .replace(/ /g, '-');
}

const anchorCache = new Map<string, Set<string>>();
function anchors(markdownFile: string): Set<string> {
  let result = anchorCache.get(markdownFile);
  if (!result) {
    result = new Set(
      readFileSync(markdownFile, 'utf8')
        .split('\n')
        .filter((line) => /^#{1,6} /.test(line))
        .map((line) => slug(line.replace(/^#+ /, ''))),
    );
    anchorCache.set(markdownFile, result);
  }
  return result;
}

/** Returns a problem description, or `undefined` when `target` resolves from `base`. */
function checkTarget(base: string, target: string): string | undefined {
  const [file, anchor] = target.split('#', 2) as [string, string | undefined];
  const resolved = file === '' ? base : path.resolve(path.dirname(base), file);
  if (!existsSync(resolved)) {
    return `${target}: missing file`;
  }
  if (anchor && statSync(resolved).isFile() && resolved.endsWith('.md')) {
    if (!anchors(resolved).has(anchor)) {
      return `${target}: missing heading anchor`;
    }
  }
  return undefined;
}

describe('source READMEs', () => {
  it.each(directories.map((directory) => [relative(directory), directory]))(
    '%s has a README.md naming every source file',
    (_name, directory) => {
      const readme = path.join(directory, 'README.md');
      expect(existsSync(readme), `${relative(readme)} is missing`).toBe(true);
      const text = readFileSync(readme, 'utf8');
      const mentioned = new Set(
        [...text.matchAll(/[`[(]([\w.-]+\.ts)[`\])]/g)].map((match) => match[1]),
      );
      const files = readdirSync(directory).filter((name) => name.endsWith('.ts'));
      expect(
        files.filter((name) => !mentioned.has(name)),
        'files not mentioned',
      ).toEqual([]);
      expect(
        [...mentioned].filter((name) => !files.includes(name)),
        'mentioned files that do not exist',
      ).toEqual([]);
    },
  );

  it('relative README links resolve', () => {
    const problems = directories.flatMap((directory) => {
      const readme = path.join(directory, 'README.md');
      if (!existsSync(readme)) {
        return [];
      }
      return [...readFileSync(readme, 'utf8').matchAll(/\]\(([^)\s]+)\)/g)]
        .map((match) => match[1]!)
        .filter((target) => !/^[a-z]+:/i.test(target))
        .flatMap((target) => {
          const problem = checkTarget(readme, target);
          return problem ? [`${relative(readme)}: ${problem}`] : [];
        });
    });
    expect(problems).toEqual([]);
  });

  it('docs references in source files resolve', () => {
    const problems = directories.flatMap((directory) =>
      readdirSync(directory)
        .filter((name) => name.endsWith('.ts'))
        .flatMap((name) => {
          const file = path.join(directory, name);
          return [...readFileSync(file, 'utf8').matchAll(/\bdocs\/[\w/.-]+\.md(?:#[\w-]+)?/g)]
            .map((match) => match[0])
            .flatMap((target) => {
              const problem = checkTarget(path.join(repositoryRoot, 'x'), target);
              return problem ? [`${relative(file)}: ${problem}`] : [];
            });
        }),
    );
    expect(problems).toEqual([]);
  });
});
