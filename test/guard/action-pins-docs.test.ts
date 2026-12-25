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
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const OWN_ACTION_PREFIX = 'buildish-tooling/buildish-mammoth-cache/';
const USES_PATTERN = /^\s*(?:- )?uses: (.*)$/gmu;
const PINNED_ACTION_PATTERN = /^[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/u;

const readWorkflowSources = async () => {
  const userGuidePaths = (await readdir('docs/user', { recursive: true }))
    .filter((entry) => entry.endsWith('.md'))
    .map((entry) => path.join('docs/user', entry));
  const examplePaths = (await readdir('examples'))
    .filter((entry) => entry.endsWith('.yml'))
    .map((entry) => path.join('examples', entry));

  return Promise.all(
    [...userGuidePaths, ...examplePaths].map(async (sourcePath) => ({
      sourcePath,
      contents: await readFile(sourcePath, 'utf8'),
    })),
  );
};

describe('actions in user docs and example workflows', () => {
  it('pins every third-party action to a commit SHA with a version comment', async () => {
    const references = (await readWorkflowSources()).flatMap(({ sourcePath, contents }) =>
      [...contents.matchAll(USES_PATTERN)]
        .map((match) => ({ sourcePath, reference: match[1]! }))
        .filter(({ reference }) => !reference.startsWith(OWN_ACTION_PREFIX)),
    );

    expect(references).not.toHaveLength(0);
    for (const { sourcePath, reference } of references) {
      expect(reference, `${sourcePath} needs "<commit SHA> # vX.Y.Z"`).toMatch(
        PINNED_ACTION_PATTERN,
      );
    }
  });

  it('enforces the signature check in every setup-java step that installs Temurin', async () => {
    const temurinSteps = (await readWorkflowSources()).flatMap(({ sourcePath, contents }) =>
      // Every workflow step is a list item, so each part holds at most one step.
      contents
        .split(/^(?=\s*- )/mu)
        .filter(
          (step) =>
            /^\s*(?:- )?uses: *actions\/setup-java@/mu.test(step) &&
            /^\s*distribution: *['"]?temurin['"]?$/mu.test(step),
        )
        .map((step) => ({ sourcePath, step })),
    );

    expect(temurinSteps).not.toHaveLength(0);
    for (const { sourcePath, step } of temurinSteps) {
      expect(step, `${sourcePath} does not enforce the JDK signature check`).toMatch(
        /^\s*verify-signature: true$/mu,
      );
    }
  });
});
