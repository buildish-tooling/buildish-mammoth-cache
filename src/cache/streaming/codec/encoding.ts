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
 * Canonical record encoding shared by every persisted or exchanged Mammoth record.
 *
 * A `Value` is a string, safe integer, `null` or nested array; objects, booleans and floats
 * are rejected. `canonical` produces exactly one byte form (JSON with minimal escaping), a
 * record is that form plus LF within `RECORD_BYTES`, and decoding re-encodes and rejects any
 * noncanonical input. Digests are domain-separated (`mammoth:<domain>:1\0`) and length-framed.
 */

import { createHash, type Hash } from 'node:crypto';

// Protocol: docs/dev/cache-protocol.md#scalar-encoding and #digest-framing
export type Value = string | number | null | readonly Value[];

/** Maximum encoded record size including the trailing LF. */
export const RECORD_BYTES = 64 * 1024;
/** Maximum chunk accepted by {@link RecordDecoder.push}. */
export const STREAM_CHUNK_BYTES = 256 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
/** Returns `value` if it is a nonnegative safe integer (not `-0`), else throws. */
export function uint(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    Object.is(value, -0)
  ) {
    throw new Error('Expected canonical uint.');
  }
  return value;
}
/** Checked `uint` addition; throws on overflow past `MAX_SAFE_INTEGER`. */
export function add(a: number, b = 1): number {
  return uint(uint(a) + uint(b));
}
/** Returns `value` if it is a string without lone UTF-16 surrogates (so it encodes as UTF-8). */
// Module constants: a regex literal allocates a new object each time it is evaluated.
const SURROGATE = /[\ud800-\udfff]/;
// eslint-disable-next-line no-control-regex -- canonical JSON escapes all control scalars.
const NEEDS_ESCAPE = /[\u0000-\u001f"\\\ud800-\udfff]/;
export function scalar(value: unknown, nonempty = false): string {
  if (typeof value !== 'string' || (nonempty && !value.length)) {
    throw new Error('Expected scalar string.');
  }
  // Most paths/hashes contain no UTF-16 surrogate; avoid a code-point walk there.
  if (SURROGATE.test(value)) {
    for (const character of value) {
      const cp = character.codePointAt(0)!;
      if (cp >= 0xd800 && cp <= 0xdfff) {
        throw new Error('Lone UTF-16 surrogate.');
      }
    }
  }
  return value;
}
function quote(value: string): string {
  // Most strings need no escaping and contain no surrogate; one test covers both.
  if (typeof value === 'string' && !NEEDS_ESCAPE.test(value)) {
    // UTF-8 needs at most three bytes per UTF-16 unit, so short strings skip the exact count.
    if (3 * value.length + 2 > RECORD_BYTES && 2 + Buffer.byteLength(value) > RECORD_BYTES) {
      throw new Error('String exceeds record bound.');
    }
    return '"' + value + '"';
  }
  scalar(value);
  let bytes = 2 + Buffer.byteLength(value);
  if (bytes > RECORD_BYTES) {
    throw new Error('String exceeds record bound.');
  }
  // eslint-disable-next-line no-control-regex -- canonical JSON escapes all control scalars.
  const escaped = value.replace(/[\u0000-\u001f"\\]/g, (c) => {
    bytes += c === '"' || c === '\\' ? 1 : 5;
    if (bytes > RECORD_BYTES) {
      throw new Error('String exceeds record bound.');
    }
    return c === '"'
      ? '\\"'
      : c === '\\'
        ? '\\\\'
        : '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0');
  });
  return '"' + escaped + '"';
}
/**
 * Canonical JSON text of `value`; the iterative tuple walk also rejects objects, booleans,
 * unsafe numbers and cycles. The string length is a lower bound of its UTF-8 length, so
 * oversized records fail early; callers check the exact byte length once.
 */
function serialize(value: Value, maxBytes: number): string {
  // The arrays being serialized are exactly those on the stack, which stays shallow.
  const stack: { values: readonly Value[]; next: number }[] = [];
  let out = '',
    current: Value = value;
  while (true) {
    if (Array.isArray(current)) {
      if (current.length) {
        for (const frame of stack) {
          if (frame.values === current) {
            throw new Error('Cyclic canonical array.');
          }
        }
        stack.push({ values: current, next: 1 });
        out += '[';
        current = current[0];
        continue;
      }
      out += '[]';
    } else if (typeof current === 'string') {
      out += quote(current);
    } else if (current === null) {
      out += 'null';
    } else if (
      typeof current === 'number' &&
      Number.isSafeInteger(current) &&
      !Object.is(current, -0)
    ) {
      out += String(current);
    } else {
      throw new Error('Invalid canonical value.');
    }
    if (out.length > maxBytes) {
      throw new Error('Record exceeds byte bound.');
    }
    while (stack.length && stack[stack.length - 1].next === stack[stack.length - 1].values.length) {
      stack.pop();
      out += ']';
    }
    if (!stack.length) {
      return out;
    }
    const frame = stack[stack.length - 1];
    out += ',';
    current = frame.values[frame.next++];
  }
}
function bounded(text: string, maxBytes: number): Buffer {
  const result = Buffer.from(text);
  if (result.length > maxBytes) {
    throw new Error('Record exceeds byte bound.');
  }
  return result;
}
/** Canonical bytes of `value` (no trailing LF), bounded by `maxBytes`. */
export function canonical(value: Value, maxBytes = RECORD_BYTES): Buffer {
  recordEncodingWork.canonicalCalls++;
  const result = bounded(serialize(value, maxBytes), maxBytes);
  recordEncodingWork.canonicalBytes += result.length;
  return result;
}
/** Cumulative work only; callers measure deltas, never content or decoded record state. */
export const recordEncodingWork = {
  encodes: 0,
  decodes: 0,
  encodedBytes: 0,
  decodedBytes: 0,
  canonicalCalls: 0,
  canonicalBytes: 0,
};
/** One NDJSON record: canonical bytes plus LF, at most {@link RECORD_BYTES}. */
export function encodeRecord(value: Value): Buffer {
  recordEncodingWork.encodes++;
  recordEncodingWork.canonicalCalls++;
  const result = bounded(serialize(value, RECORD_BYTES - 1) + '\n', RECORD_BYTES);
  recordEncodingWork.canonicalBytes += result.length - 1;
  recordEncodingWork.encodedBytes += result.length;
  return result;
}
/** Parses one LF-terminated record and rejects it unless it is byte-for-byte canonical. */
export function decodeRecord(bytes: Uint8Array): Value {
  recordEncodingWork.decodes++;
  recordEncodingWork.decodedBytes += bytes.byteLength;
  if (bytes.byteLength > RECORD_BYTES || !bytes.byteLength || bytes[bytes.byteLength - 1] !== 10) {
    throw new Error('Invalid bounded record framing.');
  }
  const value = JSON.parse(utf8.decode(bytes)) as Value;
  if (!encodeRecord(value).equals(bytes)) {
    throw new Error('Noncanonical record encoding.');
  }
  return value;
}
/**
 * Parses one LF-terminated record that this process encoded into its own scratch. Framing
 * and bounds stay checked; the canonical re-encoding would only repeat the writer's work
 * (threat model §5b).
 */
export function decodeOwnRecord(bytes: Uint8Array): Value {
  recordEncodingWork.decodes++;
  recordEncodingWork.decodedBytes += bytes.byteLength;
  if (bytes.byteLength > RECORD_BYTES || !bytes.byteLength || bytes[bytes.byteLength - 1] !== 10) {
    throw new Error('Invalid bounded record framing.');
  }
  return JSON.parse(utf8.decode(bytes)) as Value;
}
/** A decoded record with its raw bytes and byte offsets within the stream; `index` is 1-based. */
export interface RecordFrame {
  readonly value: Value;
  readonly raw: Buffer;
  readonly start: number;
  readonly end: number;
  readonly index: number;
}

/** Synchronous bounded framing shared by sequential and positional readers. */
export class RecordDecoder {
  private record?: Buffer;
  private length = 0;
  private offset = 0;
  private index = 0;

  /** `owned` decodes records this process wrote, see {@link decodeOwnRecord}. */
  constructor(
    private readonly allocated?: () => void,
    private readonly owned = false,
  ) {}

  reset(): void {
    this.length = 0;
    this.offset = 0;
    this.index = 0;
  }

  *push(chunk: Uint8Array): Generator<RecordFrame> {
    if (!(chunk instanceof Uint8Array) || chunk.byteLength > STREAM_CHUNK_BYTES) {
      throw new Error('Invalid resident stream chunk.');
    }
    const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    for (let at = 0; at < bytes.length;) {
      const lf = bytes.indexOf(10, at),
        end = lf < 0 ? bytes.length : lf + 1,
        size = end - at;
      if (this.length + size > RECORD_BYTES) {
        throw new Error('Record exceeds byte bound.');
      }
      let raw: Buffer | undefined;
      if (this.length === 0 && lf >= 0) {
        raw = Buffer.from(bytes.subarray(at, end));
      } else {
        if (!this.record) {
          this.allocated?.();
          this.record = Buffer.allocUnsafe(RECORD_BYTES);
        }
        bytes.copy(this.record, this.length, at, end);
        this.length += size;
        if (lf >= 0) {
          raw = Buffer.from(this.record.subarray(0, this.length));
        }
      }
      at = end;
      if (raw) {
        const start = this.offset;
        this.offset = add(this.offset, raw.length);
        this.index = add(this.index);
        this.length = 0;
        const value = this.owned ? decodeOwnRecord(raw) : decodeRecord(raw);
        yield { value, raw, start, end: this.offset, index: this.index };
      }
    }
  }

  finish(): void {
    if (this.length) {
      throw new Error('Truncated NDJSON record.');
    }
  }
}
/** Decodes an NDJSON byte stream; throws on a truncated final record. */
export async function* decodeRecords(
  source: AsyncIterable<Uint8Array>,
  decoder = new RecordDecoder(),
): AsyncGenerator<RecordFrame> {
  for await (const chunk of source) {
    yield* decoder.push(chunk);
  }
  decoder.finish();
}
export async function* encodeRecords(
  records: AsyncIterable<Value> | Iterable<Value>,
): AsyncGenerator<Buffer> {
  for await (const value of records) {
    yield encodeRecord(value);
  }
}
/**
 * Domain-separated SHA-256 over a sequence of values. Each `update` hashes an 8-byte length
 * followed by the canonical bytes, so concatenations cannot collide.
 */
export class Digest {
  private hash: Hash;

  constructor(domain: string) {
    if (!/^[a-z][a-z0-9-]*$/.test(domain)) {
      throw new Error('Invalid digest domain.');
    }
    this.hash = createHash('sha256').update(`mammoth:${domain}:1\0`);
  }

  update(value: Value): this {
    return this.encoded(canonical(value));
  }

  encoded(bytes: Buffer): this {
    const n = Buffer.allocUnsafe(8);
    n.writeBigUInt64BE(BigInt(bytes.length));
    this.hash.update(n).update(bytes);
    return this;
  }

  /** For already bounded model/producer configuration projections, never file lists. */
  projection(value: Value): this {
    const text = serialize(value, Infinity),
      n = Buffer.allocUnsafe(8);
    n.writeBigUInt64BE(BigInt(Buffer.byteLength(text)));
    this.hash.update(n).update(text);
    return this;
  }

  copy(): Digest {
    const copy = new Digest('copy');
    copy.hash = this.hash.copy();
    return copy;
  }

  digest(): string {
    return this.hash.copy().digest('hex');
  }
}
/** Hex digest of one value in `domain`; the identity hash used for ids, keys and file names. */
export const H = (domain: string, value: Value): string =>
  new Digest(domain).projection(value).digest();
/** Plain SHA-256 of bytes, for content digests (no domain separation). */
export const rawSha = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');
/** Asserts `value` is an array, optionally with tag `value[0]` and an exact length. */
export function tuple(value: Value, tag?: string, length?: number): readonly Value[] {
  if (
    !Array.isArray(value) ||
    (tag !== undefined && value[0] !== tag) ||
    (length !== undefined && value.length !== length)
  ) {
    throw new Error(`Invalid ${tag ?? 'tuple'} shape.`);
  }
  return value;
}
/** Throws `Mismatched <label>.` unless both values have identical canonical bytes. */
export function equal(a: Value, b: Value, label = 'binding'): void {
  if (!canonical(a).equals(canonical(b))) {
    throw new Error(`Mismatched ${label}.`);
  }
}
