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
 * `WorkflowArtifactBackend` over `@actions/artifact`. Raw worker mode (`skipArchive` /
 * `skipDecompress`) transfers one file without the zip wrapper; the returned descriptor
 * then carries that file's basename as the artifact name.
 */

import path from 'node:path';
import artifactClient, { type ArtifactClient } from '@actions/artifact';

import {
  STANDARD_WORKFLOW_ARTIFACT_BACKEND_CAPABILITIES,
  type ArtifactLookupScope,
  type WorkflowArtifactBackend,
  type WorkflowArtifactDescriptor,
} from '../../delta/backend';

/**
 * Creates a {@link WorkflowArtifactBackend} backed by the `@actions/artifact` client.
 *
 * @param client - Artifact client to delegate to; defaults to the global `artifactClient`.
 */
export function createGitHubWorkflowArtifactBackend(
  client: ArtifactClient = artifactClient,
): WorkflowArtifactBackend {
  return {
    capabilities: {
      ...STANDARD_WORKFLOW_ARTIFACT_BACKEND_CAPABILITIES,
      supportsRawWorkerArchives: true,
    },
    async uploadArtifact(name, files, rootDirectory, options) {
      if (options?.skipArchive && files.length !== 1) {
        throw new Error('Raw worker upload requires exactly one file.');
      }
      const actualName = options?.skipArchive ? path.basename(files[0]!) : name;
      const response = await client.uploadArtifact(name, [...files], rootDirectory, options);

      if (!response.id || typeof response.size !== 'number') {
        throw new Error(
          `Artifact upload for '${name}' did not return a valid artifact identifier.`,
        );
      }

      return {
        id: response.id,
        name: actualName,
        size: response.size,
        digest: response.digest ?? null,
      };
    },
    async listArtifacts(options) {
      const response = await client.listArtifacts({
        latest: options?.latest,
        findBy: toGitHubFindBy(options?.scope),
      });

      return response.artifacts.map(toArtifactDescriptor);
    },
    async getArtifact(name, options) {
      const response = await client.getArtifact(
        name,
        options?.scope ? { findBy: toGitHubFindBy(options.scope) } : undefined,
      );
      return toArtifactDescriptor(response.artifact);
    },
    async downloadArtifact(artifactId, options) {
      const response = await client.downloadArtifact(artifactId, {
        path: options?.path,
        expectedHash: options?.expectedHash,
        ...(options?.skipDecompress ? { skipDecompress: true } : {}),
        findBy: toGitHubFindBy(options?.scope),
      });

      if (!response.downloadPath) {
        throw new Error(`Artifact download for id '${artifactId}' did not return a download path.`);
      }

      return {
        downloadPath: response.downloadPath,
        digestMismatch: response.digestMismatch ?? false,
      };
    },
    async deleteArtifact(name, options) {
      await client.deleteArtifact(
        name,
        options?.scope ? { findBy: toGitHubFindBy(options.scope) } : undefined,
      );
    },
  };
}

function toGitHubFindBy(scope: ArtifactLookupScope | undefined):
  | {
      readonly token: string;
      readonly workflowRunId: number;
      readonly repositoryOwner: string;
      readonly repositoryName: string;
    }
  | undefined {
  if (!scope) {
    return undefined;
  }

  const normalizedRepository = scope.repository.trim();
  if (!/^[^/\s]+\/[^/\s]+$/u.test(normalizedRepository)) {
    throw new Error(
      `Artifact lookup scope repository '${scope.repository}' must use 'owner/name' form.`,
    );
  }
  const [repositoryOwner, repositoryName] = normalizedRepository.split('/');

  return {
    token: scope.token,
    workflowRunId: scope.runId,
    repositoryOwner,
    repositoryName,
  };
}

function toArtifactDescriptor(artifact: {
  readonly id: number;
  readonly name: string;
  readonly size: number;
  readonly digest?: string;
}): WorkflowArtifactDescriptor {
  return {
    id: artifact.id,
    name: artifact.name,
    size: artifact.size,
    digest: artifact.digest ?? null,
  };
}
