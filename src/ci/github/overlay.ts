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

/** OverlayFS driver for the GitHub entrypoints; hosted runners mount through `sudo -n`. */

import { BUSY_RETRY, linuxOverlayMount } from '../../cache/streaming/overlay/overlay-mount';
import type { CompositeHost } from '../../host/types';

/**
 * Post waits for descendants of stopped consumers. Prepare only unmounts while rolling back
 * a failed activation, which must not hold up the build for long.
 */
export function gitHubOverlayMount(
  host: Pick<CompositeHost, 'warning'>,
  phase: 'prepare' | 'post',
) {
  return linuxOverlayMount(
    process.env.RUNNER_ENVIRONMENT === 'github-hosted' && process.env.GITHUB_ACTIONS === 'true',
    {
      warn: (message) => host.warning(message),
      busyRetryMs: phase === 'post' ? BUSY_RETRY.budgetMs : 5000,
    },
  );
}
