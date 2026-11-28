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
 * Bundle entry point of the Maven action's `main` (prepare) step. Reads and normalizes
 * inputs, builds the GitHub host, platform and backend factories, and runs the shared
 * prepare phase. Failures are reported through `setFailed`, never thrown to the runtime.
 */

import { linuxOverlayMount } from '../../../cache/streaming/overlay/overlay-mount';
import { MavenBuildToolAdapter } from '../../../build-tool/maven/adapter';
import {
  readMavenActionInputs,
  resolveMavenActionInputsFromConfigFile,
  normalizeMavenActionConfig,
} from '../../../build-tool/maven/config';
import { runStreamingPrepare } from '../../../phases/streaming/prepare';
import { gitHubStreamingFactories } from '../streaming';
import { createGitHubHost } from '../host';
import { createGitHubPlatform } from '../provider';
import type { NormalizedMavenConfig } from '../../../config/types';
import { readGitHubPlatformActionInputs } from '../action-inputs';

const runtimeHost = createGitHubHost();
const ciProvider = createGitHubPlatform({
  env: process.env,
  ...readGitHubPlatformActionInputs(runtimeHost, 'maven'),
});

async function main(): Promise<void> {
  const directInputs = readMavenActionInputs(runtimeHost);
  const rawInputs = await resolveMavenActionInputsFromConfigFile(directInputs, {
    workspace: ciProvider.context.workspace,
  });
  const config: NormalizedMavenConfig = normalizeMavenActionConfig(rawInputs, {
    phase: 'prepare',
    ciContext: ciProvider.context,
    env: process.env,
  });

  await runStreamingPrepare({
    ...gitHubStreamingFactories(config.mavenUserHome),
    overlayMount: linuxOverlayMount(
      process.env.RUNNER_ENVIRONMENT === 'github-hosted' && process.env.GITHUB_ACTIONS === 'true',
    ),
    providerId: 'github',
    // Dedicated job root/completed consumers; tool inspection supplies fresh evidence.
    assertCurrent: (): undefined => {},
    runtimeHost,
    ciProvider,
    config,
    buildToolAdapterFactory: () => new MavenBuildToolAdapter(config),
  });
}

main().catch((error: unknown) => {
  runtimeHost.setFailed(error instanceof Error ? error.message : String(error));
});
