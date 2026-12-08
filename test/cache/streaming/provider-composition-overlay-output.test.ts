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
import { expect, it, vi } from 'vitest';
import * as streaming from '../../../src/cache/streaming/prepare';
import type { Overlay } from '../../../src/cache/streaming/overlay/overlay';
import { runStreamingPrepare } from '../../../src/phases/streaming/prepare';
import { fixture } from './provider-composition-fixtures';

// A real mount needs privileges; MAMMOTH_TEST_OVERLAY integration tests cover activation itself.
vi.mock('../../../src/cache/streaming/prepare', async (original) => {
  const actual = await original<typeof streaming>();
  return { ...actual, prepareStreaming: vi.fn(actual.prepareStreaming) };
});

function prepareWithOverlay(active: boolean) {
  vi.mocked(streaming.prepareStreaming).mockClear();
  vi.mocked(streaming.prepareStreaming).mockImplementationOnce(async (request) => {
    const actual = await vi.importActual<typeof streaming>('../../../src/cache/streaming/prepare');
    const result = await actual.prepareStreaming(request);
    expect(result.overlay).toBeNull();
    // Prepare reads only the mount target from an active overlay.
    const overlay = Object.assign(new Array(12).fill(null), { 10: '' }) as unknown as Overlay;
    return { ...result, overlay: active ? overlay : null };
  });
}

it.each([true, false])('reports overlay-fs-active=%s from the prepared overlay', async (active) => {
  prepareWithOverlay(active);
  const f = await fixture('gradle', { 'read-only': 'false' });
  await runStreamingPrepare(f.deps);
  expect(streaming.prepareStreaming).toHaveBeenCalledTimes(1);
  expect(f.outputs.get('overlay-fs-active')).toBe(String(active));
});

it('does not report an overlay whose activation fails', async () => {
  prepareWithOverlay(true);
  const f = await fixture('gradle', { 'read-only': 'false' });
  const controller = new AbortController();
  // Preparation has returned with the overlay; cancel before the activation checks run.
  const timing = {
    info: (message: string) => {
      if (message.startsWith('Mammoth: Finished preparation')) {
        controller.abort(new Error('cancelled before activation'));
      }
    },
  };
  await expect(
    runStreamingPrepare({ ...f.deps, timing, signal: controller.signal }),
  ).rejects.toThrow('cancelled before activation');
  expect(f.outputs.get('overlay-fs-active')).toBe('false');
});
