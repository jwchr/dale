const HASH = /^[a-f0-9]{64}$/;
const FEED = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const LABEL = /^[a-zA-Z0-9_-]+$/;
const FOOTER = 8, MARK = 0x44504b31; // DPK1
export const RAW_PACK_NAME = /^(\d{13})-(\d{13})-([a-f0-9]{64})\.pack$/;
export const RAW_PACK_MAX_BYTES = 20_000_000;
export const RAW_PACK_QUARTER_MS = 15 * 60_000;

export interface RawPackManifest {
  v: 1;
  feed: string;
  receivedAt: number;
  sha256: string;
  gzipBytes: number;
  /** Sets apart answers a feed receives together, as in today's file names. */
  label?: string;
}

type IndexAnswer = RawPackManifest & Record<string, unknown> & { start: number };
const invalid = (): never => { throw new Error('raw-pack-invalid'); };
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const receipt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1e12 && value < 1e13;

function validateIndex(value: unknown, indexStart: number) {
  if (!record(value) || value.v !== 1 || typeof value.feed !== 'string' || !FEED.test(value.feed)
    || !Array.isArray(value.answers) || !value.answers.length) return invalid();
  let end = 0, previous = '';
  for (const answer of value.answers as unknown[]) {
    if (!record(answer) || answer.v !== 1 || answer.feed !== value.feed || answer.start !== end
      || !receipt(answer.receivedAt) || typeof answer.sha256 !== 'string' || !HASH.test(answer.sha256)
      || typeof answer.gzipBytes !== 'number' || !Number.isSafeInteger(answer.gzipBytes)
      || answer.gzipBytes <= 0 || answer.gzipBytes > indexStart - end
      || (answer.label !== undefined && (typeof answer.label !== 'string' || !LABEL.test(answer.label)))) return invalid();
    // Receipt time, label, hash. A space sorts before every character a label can hold.
    const position = `${answer.receivedAt} ${(answer.label as string | undefined) ?? ''} ${answer.sha256}`;
    if (position <= previous) return invalid();
    end += answer.gzipBytes;
    previous = position;
  }
  if (end !== indexStart) return invalid();
  return { feed: value.feed, answers: value.answers as IndexAnswer[], indexStart };
}

export function packRawAnswers<T extends RawPackManifest>(answers: readonly { gzip: Uint8Array; manifest: T }[]): Uint8Array<ArrayBuffer> {
  return encodeRawPack(answers.map(answer => answer.manifest), (i, target) => {
    const gzip = answers[i]!.gzip;
    if (gzip.byteLength !== target.byteLength) invalid();
    target.set(gzip);
  });
}

/** Fill each original's range directly, so the writer need not keep the source BLOBs in memory. */
export function encodeRawPack(manifests: readonly RawPackManifest[], write: (i: number, target: Uint8Array<ArrayBuffer>) => void) {
  let indexStart = 0;
  const entries = manifests.map(manifest => {
    if (Object.hasOwn(manifest, 'start')) return invalid();
    const start = indexStart;
    indexStart += manifest.gzipBytes;
    return { start, ...manifest };
  });
  const index = { v: 1, feed: manifests[0]?.feed, answers: entries };
  validateIndex(index, indexStart);
  const json = JSON.stringify(index);
  // Count UTF-8 bytes up front so the index can be encoded directly into the output.
  let indexBytes = 0;
  for (const char of json) {
    const point = char.codePointAt(0)!;
    indexBytes += point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
  }
  const total = indexStart + indexBytes + FOOTER;
  if (total > RAW_PACK_MAX_BYTES) return invalid();
  const bytes = new Uint8Array(total);
  for (const [i, entry] of entries.entries()) write(i, bytes.subarray(entry.start, entry.start + entry.gzipBytes));
  new TextEncoder().encodeInto(json, bytes.subarray(indexStart, indexStart + indexBytes));
  const footer = new DataView(bytes.buffer, indexStart + indexBytes);
  footer.setUint32(0, indexBytes);
  footer.setUint32(4, MARK);
  return bytes;
}

/** On a short tail, needed is the total number of bytes to read from the end. */
export function readRawPackIndex(tail: Uint8Array, objectSize: number) {
  if (!Number.isSafeInteger(objectSize) || objectSize <= FOOTER || tail.byteLength > objectSize) return invalid();
  if (tail.byteLength < FOOTER) return { needed: FOOTER } as const;
  const footer = new DataView(tail.buffer, tail.byteOffset + tail.byteLength - FOOTER, FOOTER);
  if (footer.getUint32(4) !== MARK) return invalid();
  const size = footer.getUint32(0), needed = size + FOOTER, indexStart = objectSize - needed;
  if (!size || indexStart <= 0) return invalid();
  if (tail.byteLength < needed) return { needed };
  let index: unknown;
  try { index = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(tail.subarray(tail.byteLength - needed, -FOOTER))); }
  catch { return invalid(); }
  return validateIndex(index, indexStart);
}

export function readRawPack<B extends ArrayBufferLike>(bytes: Uint8Array<B>) {
  const index = readRawPackIndex(bytes, bytes.byteLength);
  if ('needed' in index) return invalid();
  return { feed: index.feed, answers: index.answers.map(({ start, ...manifest }) =>
    ({ manifest, gzip: bytes.subarray(start, start + manifest.gzipBytes) })) };
}

export function rawPackName(answers: readonly { manifest: RawPackManifest }[], sha256: string) {
  const first = answers[0]?.manifest.receivedAt, last = answers.at(-1)?.manifest.receivedAt;
  if (!receipt(first) || !receipt(last) || first > last || !HASH.test(sha256)) return invalid();
  return `${first}-${last}-${sha256}.pack`;
}
