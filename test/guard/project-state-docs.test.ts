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

import { readFile, readdir } from 'node:fs/promises';
import * as path from 'node:path';

import { describe, expect, it } from 'vitest';

describe('project-state documentation', () => {
  it('labels every static-page development link as unreleased development documentation', async () => {
    const pagePaths = (await readdir('site/pages', { recursive: true }))
      .filter((entry) => entry.endsWith('.md'))
      .map((entry) => path.join('site/pages', entry));

    for (const pagePath of pagePaths) {
      const page = await readFile(pagePath, 'utf8');
      for (const match of page.matchAll(/\[([^\]]+)\]\(([^)]+)\)/gu)) {
        if (!match[2]!.startsWith('development/')) {
          continue;
        }
        expect(match[1], `${pagePath} has a generically labelled development link`).toMatch(
          /development|unreleased/iu,
        );
      }
      for (const match of page.matchAll(
        /buildish-component-link[^>\r\n]*kind="development"[^>\r\n]*label="([^"]+)"/gu,
      )) {
        expect(match[1], `${pagePath} has a generically labelled development shortcode`).toMatch(
          /development|unreleased/iu,
        );
      }
    }
  });

  it('links the homepage to released documentation', async () => {
    const homepage = await readFile('site/pages/_index.md', 'utf8');

    expect(homepage).toContain(
      '](releases/{{< buildish-component-version >}}/user/getting-started/)',
    );
    expect(homepage).toContain('kind="docs"');
  });
});
