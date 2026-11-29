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

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { describe, expect, it, vi } from 'vitest';

import type { HttpHeadersByHost } from '../../../../src/ci/types';
import type { NormalizedGradleConfig } from '../../../../src/config/types';
import {
  MAX_CHECKSUM_RESPONSE_BYTES,
  MAX_JAR_RESPONSE_BYTES,
  MAX_SIGNATURE_RESPONSE_BYTES,
  deriveWrapperDownloadPlan,
  provisionWrapperJars,
} from '../../../../src/build-tool/gradle/wrapper/download';
import { validateTargetWrapperProperties } from '../../../../src/build-tool/gradle/wrapper/static-validation';
import type { ValidatedWrapperPropertiesFile } from '../../../../src/build-tool/gradle/wrapper/types';

describe('deriveWrapperDownloadPlan', () => {
  it('maps two-segment distribution versions to three-segment Gradle source tags', async () => {
    await withValidatedWrappers(
      {
        'gradle/wrapper/gradle-wrapper.properties': validWrapperProperties({
          distributionUrl: 'https\\://services.gradle.org/distributions/gradle-8.14-bin.zip',
        }),
      },
      async ([wrapper]) => {
        expect(deriveWrapperDownloadPlan(wrapper)).toEqual({
          relativePath: 'gradle/wrapper/gradle-wrapper.properties',
          distributionVersion: '8.14',
          wrapperSourceVersion: '8.14.0',
          wrapperChecksumUrl:
            'https://services.gradle.org/distributions/gradle-8.14-wrapper.jar.sha256',
          wrapperSignatureUrl:
            'https://services.gradle.org/distributions/gradle-8.14-wrapper.jar.asc',
          wrapperJarUrl:
            'https://raw.githubusercontent.com/gradle/gradle/v8.14.0/gradle/wrapper/gradle-wrapper.jar',
        });
      },
    );
  });

  it('preserves three-segment distribution versions for the Gradle source tag', async () => {
    await withValidatedWrappers(
      {
        'gradle/wrapper/gradle-wrapper.properties': validWrapperProperties({
          distributionUrl: 'https\\://services.gradle.org/distributions/gradle-9.4.1-bin.zip',
        }),
      },
      async ([wrapper]) => {
        expect(deriveWrapperDownloadPlan(wrapper).wrapperJarUrl).toBe(
          'https://raw.githubusercontent.com/gradle/gradle/v9.4.1/gradle/wrapper/gradle-wrapper.jar',
        );
      },
    );
  });
});

describe('provisionWrapperJars', () => {
  it.each(['missing', 'matching', 'mismatched'] as const)(
    'keeps %s JAR provisioning through the consumer launcher in multiple wrapper directories',
    async (existingJar) => {
      await withWorkspace(
        {
          'gradle/wrapper/gradle-wrapper.properties': validWrapperProperties(),
          'nested/gradle/wrapper/gradle-wrapper.properties': validWrapperProperties({
            distributionUrl: 'https\\://services.gradle.org/distributions/gradle-9.4.1-bin.zip',
          }),
        },
        async (workspace) => {
          const wrappers = await validateTargetWrapperProperties(
            { ...baseConfig, wrapperSelectionMode: 'all' },
            workspace,
          );
          expect(wrappers).toHaveLength(2);
          const jarBytes = Buffer.from('verified launcher fixture jar');
          const jarSha256 = sha256(jarBytes);
          for (const wrapper of wrappers) {
            if (existingJar !== 'missing') {
              await writeFile(
                path.join(path.dirname(wrapper.absolutePath), 'gradle-wrapper.jar'),
                existingJar === 'matching' ? jarBytes : Buffer.from('wrong jar'),
              );
            }
          }
          const verifyWrapperSignature = vi.fn(async () => {});
          const provisioned = await provisionWrapperJars(wrappers, {
            fetchImpl: async (input: string | URL | Request): Promise<Response> => {
              const url = String(input);
              if (url.endsWith('.sha256')) {
                return new Response(`${jarSha256.toUpperCase()}\n`);
              }
              if (url.endsWith('.asc')) {
                return new Response(TEST_SIGNATURE_ARMORED);
              }
              if (url.endsWith('/gradle-wrapper.jar')) {
                if (existingJar === 'matching') {
                  throw new Error('Matching JAR must not be downloaded');
                }
                return new Response(jarBytes);
              }
              throw new Error(`Unexpected fetch URL: ${url}`);
            },
            verifyWrapperSignature,
          });
          expect(verifyWrapperSignature).toHaveBeenCalledTimes(2);
          expect(provisioned.map((result) => result.wasDownloaded)).toEqual([
            existingJar !== 'matching',
            existingJar !== 'matching',
          ]);
          const launcher = path.resolve('test/fixtures/gradle-wrapper/gradlew-include.sh');
          const runLauncher = (appHome: string) =>
            promisify(execFile)(
              'sh',
              [
                '-c',
                'curl() { echo "replacement download attempted" >&2; return 97; }; . "$1"',
                'launcher-test',
                launcher,
              ],
              { env: { ...process.env, APP_HOME: appHome }, timeout: 5000 },
            );
          for (const wrapper of wrappers) {
            const directory = path.dirname(wrapper.absolutePath);
            const appHome = path.resolve(directory, '../..');
            const version = deriveWrapperDownloadPlan(wrapper).distributionVersion;
            const sidecar = path.join(directory, `gradle-wrapper-${version}.jar.sha256`);
            await expect(readFile(sidecar, 'utf8')).resolves.toBe(`${jarSha256}\n`);
            await expect(
              readFile(path.join(directory, `gradle-wrapper-${version}.jar.asc`), 'utf8'),
            ).resolves.toBe(TEST_SIGNATURE_ARMORED);
            await runLauncher(appHome);
            await expect(readFile(path.join(directory, 'gradle-wrapper.jar'))).resolves.toEqual(
              jarBytes,
            );

            // Without the compatibility file the same launcher deletes the JAR and tries curl.
            await rm(sidecar);
            await expect(runLauncher(appHome)).rejects.toThrow(/replacement download attempted/);
            await expect(readFile(path.join(directory, 'gradle-wrapper.jar'))).rejects.toThrow(
              /ENOENT/,
            );
          }
        },
      );
    },
  );

  it('downloads, verifies, and writes the wrapper jar beside the properties file', async () => {
    await withValidatedWrappers(
      {
        'gradle/wrapper/gradle-wrapper.properties': validWrapperProperties(),
      },
      async ([wrapper]) => {
        const jarBytes = Buffer.from('verified wrapper jar');
        const jarSha256 = sha256(jarBytes);
        const verifyWrapperSignature = vi.fn(async () => {});

        const provisioned = await provisionWrapperJars([wrapper], {
          fetchImpl: async (input: string | URL | Request): Promise<Response> => {
            const url = String(input);

            if (url.endsWith('gradle-8.14-wrapper.jar.sha256')) {
              return new Response(`${jarSha256}\n`, { status: 200 });
            }

            if (url.endsWith('gradle-8.14-wrapper.jar.asc')) {
              return new Response(TEST_SIGNATURE_ARMORED, { status: 200 });
            }

            if (url.endsWith('/v8.14.0/gradle/wrapper/gradle-wrapper.jar')) {
              return new Response(jarBytes, { status: 200 });
            }

            throw new Error(`Unexpected fetch URL: ${url}`);
          },
          verifyWrapperSignature,
        });

        expect(provisioned).toHaveLength(1);
        expect(provisioned[0]).toMatchObject({
          distributionVersion: '8.14',
          wrapperSourceVersion: '8.14.0',
          expectedWrapperJarSha256: jarSha256,
          wasDownloaded: true,
        });
        expect(verifyWrapperSignature).toHaveBeenCalledOnce();
        const verifiedCall = verifyWrapperSignature.mock.calls[0] as unknown as
          [Uint8Array, string, { readonly relativePath: string }] | undefined;
        expect(verifiedCall).toBeDefined();
        const [verifiedJarBytes, verifiedSignature, verifiedPlan] = verifiedCall!;
        expect(Buffer.from(verifiedJarBytes)).toEqual(jarBytes);
        expect(verifiedSignature).toBe(TEST_SIGNATURE_ARMORED);
        expect(verifiedPlan).toEqual(
          expect.objectContaining({ relativePath: wrapper.relativePath }),
        );
        await expect(
          readFile(path.join(path.dirname(wrapper.absolutePath), 'gradle-wrapper.jar')),
        ).resolves.toEqual(jarBytes);
        await expect(
          readFile(
            path.join(path.dirname(wrapper.absolutePath), 'gradle-wrapper-8.14.jar.sha256'),
            'utf8',
          ),
        ).resolves.toBe(`${jarSha256}\n`);
        await expect(
          readFile(
            path.join(path.dirname(wrapper.absolutePath), 'gradle-wrapper-8.14.jar.asc'),
            'utf8',
          ),
        ).resolves.toBe(TEST_SIGNATURE_ARMORED);
        expect(await readdir(path.dirname(wrapper.absolutePath))).toEqual([
          'gradle-wrapper-8.14.jar.asc',
          'gradle-wrapper-8.14.jar.sha256',
          'gradle-wrapper.jar',
          'gradle-wrapper.properties',
        ]);
      },
    );
  });

  it('uses the authenticated GitHub API wrapper download when exact-host headers are available', async () => {
    await withValidatedWrappers(
      {
        'gradle/wrapper/gradle-wrapper.properties': validWrapperProperties(),
      },
      async ([wrapper]) => {
        const jarBytes = Buffer.from('verified wrapper jar');
        const jarSha256 = sha256(jarBytes);
        const verifyWrapperSignature = vi.fn(async () => {});
        const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);

          if (url.endsWith('gradle-8.14-wrapper.jar.sha256')) {
            // The timeout signal is always present; only verify that no auth headers are sent.
            expect(init?.headers).toBeUndefined();
            return new Response(`${jarSha256}\n`, { status: 200 });
          }

          if (url.endsWith('gradle-8.14-wrapper.jar.asc')) {
            expect(init?.headers).toBeUndefined();
            return new Response(TEST_SIGNATURE_ARMORED, { status: 200 });
          }

          if (
            url ===
            'https://api.github.com/repos/gradle/gradle/contents/gradle/wrapper/gradle-wrapper.jar?ref=v8.14.0'
          ) {
            const headers = new Headers(init?.headers);
            expect(headers.get('authorization')).toBe('Bearer ghs_test_token');
            expect(headers.get('accept')).toBe('application/vnd.github.raw');
            expect(headers.get('x-github-api-version')).toBe('2022-11-28');
            return new Response(jarBytes, { status: 200 });
          }

          throw new Error(`Unexpected fetch URL: ${url}`);
        });

        const provisioned = await provisionWrapperJars([wrapper], {
          fetchImpl,
          httpHeadersByHost: createHttpHeadersByHost('api.github.com', {
            accept: 'application/vnd.github.raw',
            authorization: 'Bearer ghs_test_token',
            'x-github-api-version': '2022-11-28',
          }),
          verifyWrapperSignature,
        });

        expect(provisioned[0]?.wasDownloaded).toBe(true);
        expect(fetchImpl).toHaveBeenCalledTimes(3);
        expect(verifyWrapperSignature).toHaveBeenCalledOnce();
      },
    );
  });

  it('verifies a pre-existing wrapper jar with the detached signature when the checksum already matches', async () => {
    await withValidatedWrappers(
      {
        'gradle/wrapper/gradle-wrapper.properties': validWrapperProperties(),
      },
      async ([wrapper]) => {
        await writeFile(
          path.join(path.dirname(wrapper.absolutePath), 'gradle-wrapper-8.14.jar.sha256'),
          'stale checksum\n',
        );
        const jarBytes = Buffer.from('already present wrapper jar');
        const jarSha256 = sha256(jarBytes);
        const verifyWrapperSignature = vi.fn(async () => {});

        await writeFile(
          path.join(path.dirname(wrapper.absolutePath), 'gradle-wrapper.jar'),
          jarBytes,
        );

        const fetchImpl = vi.fn(async (input: string | URL | Request): Promise<Response> => {
          const url = String(input);

          if (url.endsWith('gradle-8.14-wrapper.jar.sha256')) {
            return new Response(`${jarSha256}\n`, { status: 200 });
          }

          if (url.endsWith('gradle-8.14-wrapper.jar.asc')) {
            return new Response(TEST_SIGNATURE_ARMORED, { status: 200 });
          }

          throw new Error(`Unexpected fetch URL: ${url}`);
        });

        const provisioned = await provisionWrapperJars([wrapper], {
          fetchImpl,
          verifyWrapperSignature,
        });

        expect(provisioned[0]?.wasDownloaded).toBe(false);
        expect(fetchImpl).toHaveBeenCalledTimes(2);
        expect(verifyWrapperSignature).toHaveBeenCalledOnce();
        const verifiedCall = verifyWrapperSignature.mock.calls[0] as unknown as
          [Uint8Array, string, { readonly relativePath: string }] | undefined;
        expect(verifiedCall).toBeDefined();
        const [verifiedJarBytes, verifiedSignature, verifiedPlan] = verifiedCall!;
        expect(Buffer.from(verifiedJarBytes)).toEqual(jarBytes);
        expect(verifiedSignature).toBe(TEST_SIGNATURE_ARMORED);
        expect(verifiedPlan).toEqual(
          expect.objectContaining({ relativePath: wrapper.relativePath }),
        );
        await expect(
          readFile(
            path.join(path.dirname(wrapper.absolutePath), 'gradle-wrapper-8.14.jar.sha256'),
            'utf8',
          ),
        ).resolves.toBe(`${jarSha256}\n`);
        await expect(
          readFile(
            path.join(path.dirname(wrapper.absolutePath), 'gradle-wrapper-8.14.jar.asc'),
            'utf8',
          ),
        ).resolves.toBe(TEST_SIGNATURE_ARMORED);
        expect(await readdir(path.dirname(wrapper.absolutePath))).toEqual([
          'gradle-wrapper-8.14.jar.asc',
          'gradle-wrapper-8.14.jar.sha256',
          'gradle-wrapper.jar',
          'gradle-wrapper.properties',
        ]);
      },
    );
  });

  it.each([false, true])(
    'rejects detached signature failures with existing JAR %s and publishes no metadata',
    async (existingJar) => {
      await withValidatedWrappers(
        {
          'gradle/wrapper/gradle-wrapper.properties': validWrapperProperties(),
        },
        async ([wrapper]) => {
          const wrapperDirectory = path.dirname(wrapper.absolutePath);
          const jarBytes = Buffer.from('verified wrapper jar');
          const jarSha256 = sha256(jarBytes);
          if (existingJar) {
            await writeFile(path.join(wrapperDirectory, 'gradle-wrapper.jar'), jarBytes);
          }

          await expect(
            provisionWrapperJars([wrapper], {
              fetchImpl: async (input: string | URL | Request): Promise<Response> => {
                const url = String(input);

                if (url.endsWith('gradle-8.14-wrapper.jar.sha256')) {
                  return new Response(`${jarSha256}\n`, { status: 200 });
                }

                if (url.endsWith('gradle-8.14-wrapper.jar.asc')) {
                  return new Response(TEST_SIGNATURE_ARMORED, { status: 200 });
                }

                if (url.endsWith('/v8.14.0/gradle/wrapper/gradle-wrapper.jar')) {
                  return new Response(jarBytes, { status: 200 });
                }

                throw new Error(`Unexpected fetch URL: ${url}`);
              },
              verifyWrapperSignature: async () => {
                throw new Error('detached signature mismatch');
              },
            }),
          ).rejects.toThrow(/detached signature mismatch/);

          expect(await readdir(wrapperDirectory)).toEqual(
            existingJar
              ? ['gradle-wrapper.jar', 'gradle-wrapper.properties']
              : ['gradle-wrapper.properties'],
          );
        },
      );
    },
  );

  it('retries transient HTTP failures and succeeds on a later attempt', async () => {
    await withValidatedWrappers(
      {
        'gradle/wrapper/gradle-wrapper.properties': validWrapperProperties(),
      },
      async ([wrapper]) => {
        const jarBytes = Buffer.from('verified wrapper jar');
        const jarSha256 = sha256(jarBytes);
        const logRetry = vi.fn();
        const sleep = vi.fn(async (_milliseconds: number) => {});
        const verifyWrapperSignature = vi.fn(async () => {});
        let checksumAttempts = 0;

        const provisioned = await provisionWrapperJars([wrapper], {
          logRetry,
          sleep,
          retryDelayMs: 5,
          fetchImpl: async (input: string | URL | Request): Promise<Response> => {
            const url = String(input);

            if (url.endsWith('gradle-8.14-wrapper.jar.sha256')) {
              checksumAttempts += 1;
              return checksumAttempts === 1
                ? new Response('temporary failure', { status: 503 })
                : new Response(`${jarSha256}\n`, { status: 200 });
            }

            if (url.endsWith('gradle-8.14-wrapper.jar.asc')) {
              return new Response(TEST_SIGNATURE_ARMORED, { status: 200 });
            }

            if (url.endsWith('/v8.14.0/gradle/wrapper/gradle-wrapper.jar')) {
              return new Response(jarBytes, { status: 200 });
            }

            throw new Error(`Unexpected fetch URL: ${url}`);
          },
          verifyWrapperSignature,
        });

        expect(provisioned[0]?.wasDownloaded).toBe(true);
        expect(checksumAttempts).toBe(2);
        expect(logRetry).toHaveBeenCalledOnce();
        expect(logRetry).toHaveBeenCalledWith(
          "Retrying download of wrapper checksum for 'gradle/wrapper/gradle-wrapper.properties' after attempt 1 of 3 failed with HTTP 503; waiting 5ms before retrying.",
        );
        expect(sleep).toHaveBeenCalledOnce();
        expect(sleep).toHaveBeenCalledWith(5);
      },
    );
  });

  it('honors Retry-After when the wrapper jar download is throttled', async () => {
    await withValidatedWrappers(
      {
        'gradle/wrapper/gradle-wrapper.properties': validWrapperProperties(),
      },
      async ([wrapper]) => {
        const jarBytes = Buffer.from('verified wrapper jar');
        const jarSha256 = sha256(jarBytes);
        const logRetry = vi.fn();
        const sleep = vi.fn(async (_milliseconds: number) => {});
        const verifyWrapperSignature = vi.fn(async () => {});
        let jarAttempts = 0;

        const provisioned = await provisionWrapperJars([wrapper], {
          logRetry,
          sleep,
          retryDelayMs: 5,
          fetchImpl: async (input: string | URL | Request): Promise<Response> => {
            const url = String(input);

            if (url.endsWith('gradle-8.14-wrapper.jar.sha256')) {
              return new Response(`${jarSha256}\n`, { status: 200 });
            }

            if (url.endsWith('gradle-8.14-wrapper.jar.asc')) {
              return new Response(TEST_SIGNATURE_ARMORED, { status: 200 });
            }

            if (url.endsWith('/v8.14.0/gradle/wrapper/gradle-wrapper.jar')) {
              jarAttempts += 1;
              return jarAttempts === 1
                ? new Response('rate limited', {
                    status: 429,
                    headers: { 'retry-after': '7' },
                  })
                : new Response(jarBytes, { status: 200 });
            }

            throw new Error(`Unexpected fetch URL: ${url}`);
          },
          verifyWrapperSignature,
        });

        expect(provisioned[0]?.wasDownloaded).toBe(true);
        expect(jarAttempts).toBe(2);
        expect(logRetry).toHaveBeenCalledOnce();
        expect(logRetry).toHaveBeenCalledWith(
          "Retrying download of wrapper JAR for 'gradle/wrapper/gradle-wrapper.properties' after attempt 1 of 3 failed with HTTP 429; waiting 7000ms before retrying.",
        );
        expect(sleep).toHaveBeenCalledOnce();
        expect(sleep).toHaveBeenCalledWith(7000);
      },
    );
  });

  it('fails fast on a 404 checksum response without retrying', async () => {
    await withValidatedWrappers(
      {
        'gradle/wrapper/gradle-wrapper.properties': validWrapperProperties(),
      },
      async ([wrapper]) => {
        const logRetry = vi.fn();
        const sleep = vi.fn(async (_milliseconds: number) => {});
        const fetchImpl = vi.fn(async (_input: string | URL | Request): Promise<Response> => {
          return new Response('not found', { status: 404 });
        });

        await expect(
          provisionWrapperJars([wrapper], {
            fetchImpl,
            logRetry,
            sleep,
          }),
        ).rejects.toThrow(/404 Not Found/);

        expect(fetchImpl).toHaveBeenCalledTimes(2);
        expect(logRetry).not.toHaveBeenCalled();
        expect(sleep).not.toHaveBeenCalled();
      },
    );
  });

  it('rejects a checksum response whose Content-Length header exceeds the limit', async () => {
    await withValidatedWrappers(
      { 'gradle/wrapper/gradle-wrapper.properties': validWrapperProperties() },
      async ([wrapper]) => {
        await expect(
          provisionWrapperJars([wrapper], {
            fetchImpl: async (input: string | URL | Request): Promise<Response> => {
              const url = String(input);
              if (url.endsWith('gradle-8.14-wrapper.jar.sha256')) {
                return new Response('a'.repeat(64), {
                  status: 200,
                  headers: { 'content-length': String(MAX_CHECKSUM_RESPONSE_BYTES + 1) },
                });
              }
              if (url.endsWith('gradle-8.14-wrapper.jar.asc')) {
                return new Response(TEST_SIGNATURE_ARMORED, { status: 200 });
              }
              throw new Error(`Unexpected fetch URL: ${url}`);
            },
          }),
        ).rejects.toThrow(/Content-Length.*exceeds the.*-byte limit/u);
      },
    );
  });

  it('rejects a signature response whose Content-Length header exceeds the limit', async () => {
    await withValidatedWrappers(
      { 'gradle/wrapper/gradle-wrapper.properties': validWrapperProperties() },
      async ([wrapper]) => {
        const jarBytes = Buffer.from('verified wrapper jar');
        const jarSha256 = sha256(jarBytes);
        await expect(
          provisionWrapperJars([wrapper], {
            fetchImpl: async (input: string | URL | Request): Promise<Response> => {
              const url = String(input);
              if (url.endsWith('gradle-8.14-wrapper.jar.sha256')) {
                return new Response(`${jarSha256}\n`, { status: 200 });
              }
              if (url.endsWith('gradle-8.14-wrapper.jar.asc')) {
                return new Response(TEST_SIGNATURE_ARMORED, {
                  status: 200,
                  headers: { 'content-length': String(MAX_SIGNATURE_RESPONSE_BYTES + 1) },
                });
              }
              throw new Error(`Unexpected fetch URL: ${url}`);
            },
          }),
        ).rejects.toThrow(/Content-Length.*exceeds the.*-byte limit/u);
      },
    );
  });

  it('rejects a wrapper JAR response whose Content-Length header exceeds the limit', async () => {
    await withValidatedWrappers(
      { 'gradle/wrapper/gradle-wrapper.properties': validWrapperProperties() },
      async ([wrapper]) => {
        const jarBytes = Buffer.from('verified wrapper jar');
        const jarSha256 = sha256(jarBytes);
        await expect(
          provisionWrapperJars([wrapper], {
            fetchImpl: async (input: string | URL | Request): Promise<Response> => {
              const url = String(input);
              if (url.endsWith('gradle-8.14-wrapper.jar.sha256')) {
                return new Response(`${jarSha256}\n`, { status: 200 });
              }
              if (url.endsWith('gradle-8.14-wrapper.jar.asc')) {
                return new Response(TEST_SIGNATURE_ARMORED, { status: 200 });
              }
              if (url.endsWith('/v8.14.0/gradle/wrapper/gradle-wrapper.jar')) {
                return new Response(jarBytes, {
                  status: 200,
                  headers: { 'content-length': String(MAX_JAR_RESPONSE_BYTES + 1) },
                });
              }
              throw new Error(`Unexpected fetch URL: ${url}`);
            },
          }),
        ).rejects.toThrow(/Content-Length.*exceeds the.*-byte limit/u);
      },
    );
  });

  it('rejects a checksum response body that exceeds the limit during streaming when no Content-Length is present', async () => {
    await withValidatedWrappers(
      { 'gradle/wrapper/gradle-wrapper.properties': validWrapperProperties() },
      async ([wrapper]) => {
        await expect(
          provisionWrapperJars([wrapper], {
            fetchImpl: async (input: string | URL | Request): Promise<Response> => {
              const url = String(input);
              if (url.endsWith('gradle-8.14-wrapper.jar.sha256')) {
                // Stream MAX_CHECKSUM_RESPONSE_BYTES + 1 bytes with no Content-Length header.
                const oversizedStream = new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.enqueue(new Uint8Array(MAX_CHECKSUM_RESPONSE_BYTES + 1));
                    controller.close();
                  },
                });
                return new Response(oversizedStream, { status: 200 });
              }
              throw new Error(`Unexpected fetch URL: ${url}`);
            },
          }),
        ).rejects.toThrow(/exceeded the.*-byte limit during streaming/u);
      },
    );
  });

  it('rejects a wrapper JAR response body that exceeds the limit during streaming when no Content-Length is present', async () => {
    await withValidatedWrappers(
      { 'gradle/wrapper/gradle-wrapper.properties': validWrapperProperties() },
      async ([wrapper]) => {
        const jarSha256 = 'a'.repeat(64);
        await expect(
          provisionWrapperJars([wrapper], {
            fetchImpl: async (input: string | URL | Request): Promise<Response> => {
              const url = String(input);
              if (url.endsWith('gradle-8.14-wrapper.jar.sha256')) {
                return new Response(`${jarSha256}\n`, { status: 200 });
              }
              if (url.endsWith('gradle-8.14-wrapper.jar.asc')) {
                return new Response(TEST_SIGNATURE_ARMORED, { status: 200 });
              }
              if (url.endsWith('/v8.14.0/gradle/wrapper/gradle-wrapper.jar')) {
                // Stream MAX_JAR_RESPONSE_BYTES + 1 bytes with no Content-Length header.
                const chunkSize = 1024 * 1024; // 1 MiB chunks
                const chunkCount = Math.floor(MAX_JAR_RESPONSE_BYTES / chunkSize) + 1;
                const oversizedStream = new ReadableStream<Uint8Array>({
                  start(controller) {
                    for (let i = 0; i < chunkCount; i++) {
                      controller.enqueue(new Uint8Array(chunkSize));
                    }
                    controller.close();
                  },
                });
                return new Response(oversizedStream, { status: 200 });
              }
              throw new Error(`Unexpected fetch URL: ${url}`);
            },
          }),
        ).rejects.toThrow(/exceeded the.*-byte limit during streaming/u);
      },
    );
  });

  it('aborts a stalled fetch and reports a clear timeout error', async () => {
    // Verify that requestTimeoutMs causes each fetch attempt to be aborted when the server
    // never responds. The fetchImpl simulates a stalled connection by returning a promise that
    // only resolves once the AbortSignal fires.
    // Note: provisionWrapperJars issues multiple concurrent fetch calls (checksum, signature,
    // JAR), so asserting on total abort counts across concurrent promises is non-deterministic.
    // The meaningful assertion is that the overall operation rejects with a clear timeout
    // message that includes the configured timeout value.
    await withValidatedWrappers(
      { 'gradle/wrapper/gradle-wrapper.properties': validWrapperProperties() },
      async ([wrapper]) => {
        await expect(
          provisionWrapperJars([wrapper], {
            fetchImpl: async (_input: string | URL | Request, init?: RequestInit) =>
              new Promise<Response>((_resolve, reject) => {
                // Reject as soon as the per-request AbortSignal fires — this simulates a
                // fetch implementation that honours the signal (as the real globalThis.fetch does).
                init?.signal?.addEventListener('abort', () => {
                  const err = new DOMException('The operation timed out.', 'TimeoutError');
                  reject(err);
                });
              }),
            requestTimeoutMs: 5, // very short — fires almost immediately in the test
            retryAttempts: 1,
            retryDelayMs: 0,
            sleep: async () => {},
          }),
        ).rejects.toThrow(/timed out after 5ms/u);
      },
    );
  });

  it('rejects checksum mismatches and leaves no temporary files behind', async () => {
    await withValidatedWrappers(
      {
        'gradle/wrapper/gradle-wrapper.properties': validWrapperProperties(),
      },
      async ([wrapper]) => {
        const wrapperDirectory = path.dirname(wrapper.absolutePath);

        await expect(
          provisionWrapperJars([wrapper], {
            fetchImpl: async (input: string | URL | Request): Promise<Response> => {
              const url = String(input);

              if (url.endsWith('gradle-8.14-wrapper.jar.sha256')) {
                return new Response(`${'a'.repeat(64)}\n`, { status: 200 });
              }

              if (url.endsWith('gradle-8.14-wrapper.jar.asc')) {
                return new Response(TEST_SIGNATURE_ARMORED, { status: 200 });
              }

              if (url.endsWith('/v8.14.0/gradle/wrapper/gradle-wrapper.jar')) {
                return new Response(Buffer.from('mismatched wrapper jar'), { status: 200 });
              }

              throw new Error(`Unexpected fetch URL: ${url}`);
            },
          }),
        ).rejects.toThrow(/failed checksum verification/);

        expect(await readdir(wrapperDirectory)).toEqual(['gradle-wrapper.properties']);
      },
    );
  });
});

const baseConfig: NormalizedGradleConfig = {
  phase: 'prepare',
  baseDirectory: '.',
  cacheEnabled: true,
  overlayFs: true,
  dependencyCacheLayer: false,
  exportLayerEnvironment: true,
  readOnly: false,
  jobMode: 'standalone',
  dependentJobs: [],
  workerArtifactRetentionDays: 7,
  allowDuplicateDependentDeltaPaths: false,
  allowMissingDependentJobs: true,
  cacheKeyPrefix: 'buildish-mammoth-cache-',
  cachePartitions: [],
  cacheSchemaVersions: { gradle: 2, maven: 2 },
  cacheMaxDirectoryEntries: 100_000,
  wrapperSelectionMode: 'default',
  wrapperPropertiesGlob: '**/gradle/wrapper/gradle-wrapper.properties',
  defaultWrapperPropertiesFile: 'gradle/wrapper/gradle-wrapper.properties',
  wrapperPropertiesFiles: [],
  cleanupEnabled: true,
  restoreCleanupMode: 'none',
  cacheGcMode: 'off',
  cacheGcOlderThanDays: 14,
  dependencyGcIntervalMs: 259200000,
  dependencyGcForceGraceMs: 86400000,
  gradleUserHome: '/home/runner/.gradle',
};

async function withValidatedWrappers(
  files: Record<string, string>,
  testBody: (wrappers: readonly ValidatedWrapperPropertiesFile[]) => Promise<void>,
): Promise<void> {
  await withWorkspace(files, async (workspace) => {
    const wrappers = await validateTargetWrapperProperties(baseConfig, workspace);
    await testBody(wrappers);
  });
}

async function withWorkspace(
  files: Record<string, string>,
  testBody: (workspace: string) => Promise<void>,
): Promise<void> {
  const workspace = await mkdtemp(
    path.join(os.tmpdir(), 'buildish-mammoth-cache-wrapper-download-'),
  );

  try {
    for (const [relativePath, contents] of Object.entries(files)) {
      const absolutePath = path.join(workspace, relativePath);
      await mkdir(path.dirname(absolutePath), { recursive: true });
      await writeFile(absolutePath, contents, 'utf8');
    }

    await testBody(workspace);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

function validWrapperProperties(overrides: Record<string, string> = {}): string {
  const properties = {
    distributionBase: 'GRADLE_USER_HOME',
    distributionPath: 'wrapper/dists',
    distributionSha256Sum: '61ad310d3c7d3e5da131b76bbf22b5a4c0786e9d892dae8c1658d4b484de3caa',
    distributionUrl: 'https\\://services.gradle.org/distributions/gradle-8.14-bin.zip',
    validateDistributionUrl: 'true',
    zipStoreBase: 'GRADLE_USER_HOME',
    zipStorePath: 'wrapper/dists',
    ...overrides,
  };

  return `${Object.entries(properties)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n')}\n`;
}

function sha256(contents: Uint8Array): string {
  return createHash('sha256').update(contents).digest('hex');
}

const TEST_SIGNATURE_ARMORED = `-----BEGIN PGP SIGNATURE-----
Version: test

ZmFrZQ==
=abcd
-----END PGP SIGNATURE-----`;

function createHttpHeadersByHost(host: string, headers: Record<string, string>): HttpHeadersByHost {
  return new Map([[host, new Map(Object.entries(headers))]]);
}
