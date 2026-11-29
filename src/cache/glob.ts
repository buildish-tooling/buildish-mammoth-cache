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
 * Matcher for the restricted partition glob dialect validated in `config/shared.ts`: `*`
 * within one segment and `**` as a whole segment; no character classes or negation.
 */

// `literal`: a segment without `*` or `?`, whose escaped anchored regex matches only itself.
type GlobSegment = { readonly regex: RegExp } | { readonly literal: string } | 'globstar';

type GlobScope = 'exact' | 'descendants' | 'subtree';

/** A compiled matcher; `segments` takes a path already split at `/`. */
export interface CacheGlobMatcher {
  (name: string, scope?: GlobScope): boolean;
  segments(segments: readonly string[], scope?: GlobScope): boolean;
}

/**
 * Compiles cache-root-relative globs into one predicate over `/`-separated paths.
 *
 * Scopes:
 * - `exact`: `name` itself matches some pattern.
 * - `descendants`: some path strictly below directory `name` could match; used to prune
 *   directory walks without listing them.
 * - `subtree`: `name` matches a pattern ending in `**`, so `name` and everything below it
 *   match.
 */
export function createCacheGlobMatcher(patterns: readonly string[]): CacheGlobMatcher {
  const compiled: GlobSegment[][] = patterns.map((pattern) =>
    pattern
      .split('/')
      .map((segment) =>
        segment === '**'
          ? 'globstar'
          : /[*?]/.test(segment)
            ? { regex: compileSegmentRegex(segment) }
            : { literal: segment },
      ),
  );
  const segments = (path: readonly string[], scope: GlobScope = 'exact'): boolean =>
    compiled.some(
      (pattern) =>
        (scope !== 'subtree' || pattern.at(-1) === 'globstar') &&
        matchesGlobSegments(path, pattern, scope === 'descendants'),
    );
  return Object.assign((name: string, scope?: GlobScope) => segments(name.split('/'), scope), {
    segments,
  });
}

function matchesGlobSegments(
  pathSegments: readonly string[],
  patternSegments: readonly GlobSegment[],
  descendants: boolean,
  pathIndex = 0,
  patternIndex = 0,
): boolean {
  if (descendants && pathIndex === pathSegments.length) {
    return patternIndex < patternSegments.length;
  }
  if (patternIndex === patternSegments.length) {
    return pathIndex === pathSegments.length;
  }

  const patternSegment = patternSegments[patternIndex];
  if (patternSegment === 'globstar') {
    if (descendants) {
      return true;
    }
    for (let nextPathIndex = pathIndex; nextPathIndex <= pathSegments.length; nextPathIndex += 1) {
      if (
        matchesGlobSegments(
          pathSegments,
          patternSegments,
          descendants,
          nextPathIndex,
          patternIndex + 1,
        )
      ) {
        return true;
      }
    }

    return false;
  }

  if (pathIndex === pathSegments.length) {
    return false;
  }

  return (
    ('literal' in patternSegment
      ? patternSegment.literal === pathSegments[pathIndex]
      : patternSegment.regex.test(pathSegments[pathIndex])) &&
    matchesGlobSegments(pathSegments, patternSegments, descendants, pathIndex + 1, patternIndex + 1)
  );
}

function compileSegmentRegex(patternSegment: string): RegExp {
  return new RegExp(
    `^${patternSegment.replaceAll(/([.+^${}()|[\]\\])/g, '\\$1').replaceAll('*', '[^/]*')}$`,
    'u',
  );
}
