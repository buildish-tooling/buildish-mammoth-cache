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
import { completion, verifyChanged } from '../.github/actions/it-observe/evidence.mjs';
import { runStreamingPrepare } from '../src/phases/streaming/prepare';
import { runStreamingPost } from '../src/phases/streaming/post';
import { warmLayerProvider } from './cache/streaming/provider-composition-fixtures';

// Stored generation-v4 entries: objects carry their key in the reference, empties explicitly.
const object = (partition: string, sha: string) => [
  'object',
  partition,
  ['object-ref', ['family', 'compat-' + partition, partition, 'l', 'w', sha], 'k-' + sha, 1, sha],
];
const initial = {
  key: 'g1',
  entries: [object('q-proof', 'a'), object('deps', 'b'), ['empty', 'other', 'compat-other']],
};

it('accepts a changed object for the changed partition and reuse elsewhere', () => {
  const published = {
    key: 'g2',
    entries: [object('q-proof', 'c'), object('deps', 'b'), ['empty', 'other', 'compat-other']],
  };
  expect(() => verifyChanged(initial, published, published, 'q-proof')).not.toThrow();
});

it('rejects a reused object for the changed partition', () => {
  const published = { key: 'g2', entries: initial.entries };
  expect(() => verifyChanged(initial, published, published, 'q-proof')).toThrow(
    'Changed partition object was reused',
  );
});

it('reads the hand-off of a real seeded Gradle worker', async () => {
  const { worker, dependencies } = await warmLayerProvider();
  const ready = await runStreamingPrepare(dependencies);
  expect('store' in ready && ready.dependencyLayer).toBeTruthy();
  expect(
    (await runStreamingPost({ ...worker.post, lifecycle: dependencies.lifecycle })).outcome,
  ).toBe('worker-uploaded');
  await expect(completion(worker.home, 'worker-uploaded', false, true)).resolves.toMatchObject({
    outcome: 'worker-uploaded',
  });
});
