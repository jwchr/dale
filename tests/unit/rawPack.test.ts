import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { RAW_PACK_MAX_BYTES, RAW_PACK_NAME, packRawAnswers, rawPackName, readRawPack, readRawPackIndex } from '../../src/domain/rawPack';

const start = Date.parse('2026-12-25T15:00:00Z');
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const makeAnswer = (i: number, body = `synthetic answer ${i}`) => {
  const raw = new TextEncoder().encode(body), gzip = new Uint8Array(gzipSync(raw));
  return { raw, gzip, manifest: { v: 1 as const, feed: 'weather-poll', receivedAt: start + i,
    rawBytes: raw.byteLength, gzipBytes: gzip.byteLength, gzipSHA256: hash(gzip), sha256: hash(raw),
    count: 1, identical: 0, upstreamHeaderTimestamp: null, extra: { note: 'ñ, 雪, ☀️, 🌧️' } } };
};

it.each([1, 2, 30])('restores %i unchanged gzip members and their original byte sequences', count => {
  const answers = Array.from({ length: count }, (_, i) => i === 0 ? makeAnswer(i, '') : makeAnswer(i));
  const bytes = packRawAnswers(answers);
  expect(packRawAnswers(answers)).toEqual(bytes);
  const read = readRawPack(bytes);
  expect(read.feed).toBe('weather-poll');
  expect(read.answers).toHaveLength(count);
  for (const [i, { gzip, manifest }] of read.answers.entries()) {
    expect(gzip.buffer).toBe(bytes.buffer);
    expect(gzip).toEqual(answers[i]!.gzip);
    expect(new Uint8Array(gunzipSync(gzip))).toEqual(answers[i]!.raw);
    expect(manifest).toEqual(answers[i]!.manifest);
  }
  expect(RAW_PACK_NAME.exec(rawPackName(answers, hash(bytes)))?.slice(1))
    .toEqual([String(start), String(start + count - 1), hash(bytes)]);
});

function changeIndex(bytes: Uint8Array<ArrayBuffer>, change: (index: { v: number; feed: string; answers: {
  start: number; receivedAt: number; feed: string; gzipBytes: number;
}[] }) => void) {
  const indexResult = readRawPackIndex(bytes, bytes.length);
  if ('needed' in indexResult) throw new Error('fixture pack is incomplete');
  const { indexStart } = indexResult;
  const index = JSON.parse(new TextDecoder().decode(bytes.subarray(indexStart, -8)));
  change(index);
  const json = new TextEncoder().encode(JSON.stringify(index));
  const changed = new Uint8Array(indexStart + json.length + 8);
  changed.set(bytes.subarray(0, indexStart));
  changed.set(json, indexStart);
  const footer = new DataView(changed.buffer, changed.length - 8);
  footer.setUint32(0, json.length);
  footer.setUint32(4, 0x44504b31);
  return changed;
}

it.each([
  ['cut-off object', (bytes: Uint8Array<ArrayBuffer>) => bytes.subarray(0, -1)],
  ['flipped length', (bytes: Uint8Array<ArrayBuffer>) => { bytes[bytes.length - 5]! ^= 1; return bytes; }],
  ['wrong end mark', (bytes: Uint8Array<ArrayBuffer>) => { bytes[bytes.length - 1] = 0; return bytes; }],
  ['first start one byte off', (bytes: Uint8Array<ArrayBuffer>) => changeIndex(bytes, i => { i.answers[0]!.start = 1; })],
  ['overlap', (bytes: Uint8Array<ArrayBuffer>) => changeIndex(bytes, i => { i.answers[1]!.start--; })],
  ['gap', (bytes: Uint8Array<ArrayBuffer>) => changeIndex(bytes, i => { i.answers[1]!.start++; })],
  ['wrong order', (bytes: Uint8Array<ArrayBuffer>) => changeIndex(bytes, i => { i.answers[1]!.receivedAt = start - 1; })],
  ['mixed feeds', (bytes: Uint8Array<ArrayBuffer>) => changeIndex(bytes, i => { i.answers[1]!.feed = 'traffic-poll'; })],
  ['wrong version', (bytes: Uint8Array<ArrayBuffer>) => changeIndex(bytes, i => { i.v = 2; })],
  ['unsafe size', (bytes: Uint8Array<ArrayBuffer>) => changeIndex(bytes, i => { i.answers[0]!.gzipBytes = 2 ** 53; })],
  ['bytes after the end', (bytes: Uint8Array<ArrayBuffer>) => new Uint8Array([...bytes, 1])],
] as const)('rejects %s', (_label, change) => {
  expect(() => readRawPack(change(packRawAnswers([makeAnswer(0), makeAnswer(1)])))).toThrow('raw-pack-invalid');
});

it('refuses to pack empty, mixed, unsorted or incorrectly sized inputs', () => {
  const a = makeAnswer(0), b = makeAnswer(1);
  for (const answers of [[], [b, a], [a, a], [a, { ...b, manifest: { ...b.manifest, feed: 'traffic-poll' } }],
    [{ ...a, manifest: { ...a.manifest, gzipBytes: a.gzip.byteLength + 1 } }]]) {
    expect(() => packRawAnswers(answers)).toThrow('raw-pack-invalid');
  }
});

it('makes a pack up to the size every reader takes, and none bigger', () => {
  const pack = (gzipBytes: number) => {
    const small = makeAnswer(0);
    return packRawAnswers([{ gzip: new Uint8Array(gzipBytes), manifest: { ...small.manifest, gzipBytes } }]);
  };
  const around = pack(RAW_PACK_MAX_BYTES - 1000).byteLength - (RAW_PACK_MAX_BYTES - 1000);
  expect(pack(RAW_PACK_MAX_BYTES - around).byteLength).toBe(RAW_PACK_MAX_BYTES);
  expect(() => pack(RAW_PACK_MAX_BYTES - around + 1)).toThrow('raw-pack-invalid');
});

it('requests the footer then the exact tail and validates it without any gzip bytes', () => {
  const bytes = packRawAnswers([makeAnswer(0), makeAnswer(1)]);
  expect(readRawPackIndex(bytes.subarray(-4), bytes.length)).toEqual({ needed: 8 });
  const short = readRawPackIndex(bytes.subarray(-8), bytes.length);
  if (!('needed' in short)) throw new Error('fixture pack has no index');
  const { needed } = short;
  expect(needed).toBeLessThan(bytes.length);
  expect(readRawPackIndex(bytes.subarray(-needed + 1), bytes.length)).toEqual({ needed });
  expect(readRawPackIndex(bytes.subarray(-needed), bytes.length)).toEqual(readRawPackIndex(bytes, bytes.length));
  const gap = changeIndex(bytes, i => { i.answers[1]!.start++; });
  expect(() => readRawPackIndex(gap.subarray(-needed), gap.length)).toThrow('raw-pack-invalid');
});

it('keeps two answers of one millisecond with different labels, even with the same content', () => {
  const at = (label?: string, body?: string) => {
    const answer = makeAnswer(0, body);
    return { ...answer, manifest: { ...answer.manifest, ...(label === undefined ? {} : { label }) } };
  };
  const same = [at(undefined, ''), at('BUS', ''), at('RAIL', '')];
  expect(readRawPack(packRawAnswers(same)).answers.map(({ manifest }) => manifest.label)).toEqual([undefined, 'BUS', 'RAIL']);
  // The label decides before the hash does, whichever hash is lower.
  for (const [a, b] of [['one', 'two'], ['two', 'one']]) {
    expect(readRawPack(packRawAnswers([at('BUS', a), at('RAIL', b)])).answers).toHaveLength(2);
    expect(() => packRawAnswers([at('RAIL', a), at('BUS', b)])).toThrow('raw-pack-invalid');
  }
  for (const label of ['', 'a b', 'a/b']) expect(() => packRawAnswers([at(label)])).toThrow('raw-pack-invalid');
  expect(() => packRawAnswers([at('BUS', ''), at('BUS', '')])).toThrow('raw-pack-invalid');
});
