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
 * Bundle entry point of the Gradle action's `post` step. Post reads no inputs: the build
 * tool, cache root and policy come from the invocation anchor saved by prepare, so this
 * file is identical for both tools apart from the bundle it ends up in.
 */

import { createGitHubHost } from '../host';
import { gitHubStreamingFactories } from '../streaming';
import { runStreamingPost } from '../../../phases/streaming/post';
import { linuxOverlayMount } from '../../../cache/streaming/overlay/overlay-mount';

const runtimeHost = createGitHubHost();
runStreamingPost({
  ...gitHubStreamingFactories(),
  runtimeHost,
  overlayMount: linuxOverlayMount(
    process.env.RUNNER_ENVIRONMENT === 'github-hosted' && process.env.GITHUB_ACTIONS === 'true',
  ),
  // Dedicated job root/completed consumers; recovery retains its own cleanup lifetime.
  assertCurrent: (): undefined => {},
}).catch((error: unknown) => {
  runtimeHost.setFailed(error instanceof Error ? error.message : String(error));
});
