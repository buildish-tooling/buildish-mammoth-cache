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
 * Provider-neutral workflow-artifact backend. The distributed flow uses it to upload one
 * worker archive per worker job and to list and download them in the aggregator (see
 * `docs/architecture/delta-protocol.md#worker-tar-v2`). The GitHub implementation is
 * `ci/github/artifacts.ts`.
 */

/** Cross-execution lookup scope used by artifact backends when reads must escape the current run. */
export interface ArtifactLookupScope {
  /** Backend credential/token used for the lookup. */
  readonly token: string;
  /** Provider-defined run or pipeline execution identifier. */
  readonly runId: number;
  /** Repository slug in `owner/name` form. */
  readonly repository: string;
}

/** Optional lookup scoping for artifact backend operations. */
export interface ArtifactLookupOptions {
  readonly scope?: ArtifactLookupScope;
}

/** Minimal provider-neutral artifact descriptor returned by the storage layer. */
export interface WorkflowArtifactDescriptor {
  readonly id: number;
  readonly name: string;
  readonly size: number;
  readonly digest: string | null;
}

/** Download options shared by artifact backends. */
export interface WorkflowArtifactDownloadOptions extends ArtifactLookupOptions {
  /** Destination directory. */
  readonly path?: string;
  /** Digest reported by the listing; a mismatch is reported in the result, not thrown. */
  readonly expectedHash?: string;
  /** Raw worker mode: supporting backends honor this or throw, never extract a wrapper. */
  readonly skipDecompress?: boolean;
}

/** Download result returned by artifact backends. */
export interface WorkflowArtifactDownloadResult {
  readonly downloadPath: string;
  /** Whether the downloaded bytes differed from `expectedHash`; callers must reject them. */
  readonly digestMismatch: boolean;
}

/** Capability flags shared code can use to understand backend-specific artifact behavior. */
export interface WorkflowArtifactBackendCapabilities {
  /** Optional/default false; both raw flags must be honored or rejected. */
  readonly supportsRawWorkerArchives?: boolean;
  /** Whether the backend may report artifact digests that can be passed back during download. */
  readonly supportsReportedDigests: boolean;
  /** Whether upload calls support explicit retention-day overrides. */
  readonly supportsRetentionDays: boolean;
  /** Whether uploaded artifacts can be deleted programmatically after use. */
  readonly supportsDeletion: boolean;
  /** Whether lookup/download operations can target executions outside the current run. */
  readonly supportsCrossExecutionLookup: boolean;
}

/** Capability set for a feature-complete programmatic artifact backend such as GitHub Actions. */
export const STANDARD_WORKFLOW_ARTIFACT_BACKEND_CAPABILITIES: WorkflowArtifactBackendCapabilities =
  {
    supportsReportedDigests: true,
    supportsRetentionDays: true,
    supportsDeletion: true,
    supportsCrossExecutionLookup: true,
  };

/** Provider-neutral artifact backend used by the distributed cache flow. */
export interface WorkflowArtifactBackend {
  /** Declares optional artifact features that shared orchestration may need to branch on. */
  readonly capabilities: WorkflowArtifactBackendCapabilities;
  uploadArtifact(
    name: string,
    files: readonly string[],
    rootDirectory: string,
    options?: {
      readonly retentionDays?: number;
      readonly compressionLevel?: number;
      /** Raw worker mode accepts exactly one file and preserves its basename/bytes. */
      readonly skipArchive?: boolean;
    },
  ): Promise<WorkflowArtifactDescriptor>;
  listArtifacts(
    options?: ArtifactLookupOptions & { readonly latest?: boolean },
  ): Promise<readonly WorkflowArtifactDescriptor[]>;
  getArtifact(name: string, options?: ArtifactLookupOptions): Promise<WorkflowArtifactDescriptor>;
  downloadArtifact(
    artifactId: number,
    options?: WorkflowArtifactDownloadOptions,
  ): Promise<WorkflowArtifactDownloadResult>;
  deleteArtifact(name: string, options?: ArtifactLookupOptions): Promise<void>;
}
