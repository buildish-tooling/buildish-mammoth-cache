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

import path from 'node:path';
import { expect, it } from 'vitest';
import { joinUnder } from '../../../../src/cache/streaming/native/native';

it('joins validated segments exactly like path.join on normalized bases', () => {
  const root = path.parse(process.cwd()).root;
  const bases = [root, path.join(root, 'a'), path.join(root, 'a', 'b c'), process.cwd()];
  const relatives = [
    '',
    'x',
    'x/y',
    '.mammoth',
    'caches/modules-2/files-2.1/g/a/1.0/a.jar',
    'a..b/...',
  ];
  for (const base of bases) {
    for (const relative of relatives) {
      const parts = relative.split('/');
      expect(joinUnder(base, parts), `${base} ${relative}`).toBe(path.join(base, ...parts));
      expect(joinUnder(base, parts.slice(1))).toBe(path.join(base, ...parts.slice(1)));
    }
  }
});
