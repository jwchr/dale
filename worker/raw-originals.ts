import { sha256BytesHex } from './archive-digest';
import { gunzipCapped } from './bounded-body';
import type { ArchiveReader } from './arrival-backfill';
import { ArchiveFailure, archiveIO } from './transit-trouble-archive';
import { integer, object, utcDate } from './transit-trouble-reducer';
import { RAW_PACK_MAX_BYTES, RAW_PACK_NAME, RAW_PACK_QUARTER_MS, readRawPack } from '../src/domain/rawPack';

const MANIFEST = '.manifest.json';
const quarter = (at: number) => Math.floor(at / RAW_PACK_QUARTER_MS) * RAW_PACK_QUARTER_MS;
export type OriginalRange = { from: number; to: number };
/** `bad` names the packs of the open quarter already reported as unreadable, so a resumed step reports each one once. */
export type OriginalsCursor = { partition: string; after?: string; bad?: string[] };
export type RawOriginalError = 'manifest-missing' | 'bundle-missing' | 'bundle-invalid' | 'checksum-mismatch' | 'too-many';
type Receipt = { at: number; position: string; hash: string };
type Original<T> = T | RawOriginalError;
type IO = ReturnType<typeof archiveIO>;
type Get = (key: string, cap: number) => Promise<Uint8Array<ArrayBuffer> | null | undefined>;
type Pack = { key: string; first: number; last: number; hash: string };
type PackedAnswer = ReturnType<typeof readRawPack<ArrayBuffer>>['answers'][number];
type PackedReceipt = { row: Receipt; answer: PackedAnswer };
type Ready = { position: string; row: Receipt; packed?: { answer: PackedReceipt['answer']; rest: Iterator<PackedReceipt> } };
type Candidate = Ready | { position: string; pack: Pack };
export const decodeOriginalJson = (body: ArrayBuffer | Uint8Array<ArrayBuffer>): unknown =>
  JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
export const originalsCursor = (range: OriginalRange): OriginalsCursor => ({ partition: utcDate(range.from) });
export const nextOriginalPartition = (partition: string) =>
  utcDate(Date.parse(partition + 'T00:00:00Z') + 86_400_000);

export interface RawOriginalSpec<T> {
  feed: string;
  extension: 'json.gz' | 'pb.gz';
  maxRaw: number;
  singlePerStep: number;
  packedPerStep: number;
  /** How many single files are read at once; 1 when absent. Each archive read takes about a tenth of a second on the live Worker. */
  readAhead?: number;
  validTimestamp(timestamp: unknown): boolean;
  decode(raw: Uint8Array<ArrayBuffer>, at: number, upstreamTimestamp: unknown): T | undefined;
}

export class RawOriginals<T> {
  private readonly key: RegExp;
  constructor(private readonly bucket: ArchiveReader, private readonly spec: RawOriginalSpec<T>) {
    this.key = new RegExp(String.raw`^(\d{13})-([a-f0-9]{64})\.` + spec.extension.replace('.', String.raw`\.`)
      + String.raw`(?:\.manifest\.json)?$`);
  }

  private receipt(prefix: string, at: number, hash: string): Receipt {
    return { at, position: `${prefix}${at}-${hash}.${this.spec.extension}${MANIFEST}`, hash };
  }

  async step(range: OriginalRange, cursor: OriginalsCursor, deadline: number,
    take: (at: number, value: Original<T>) => boolean | Promise<boolean>,
    /** Pays for one more listing. The caller has paid for the first. */
    listMore: () => boolean = () => true,
    options?: {
      /** Reserve the upper bound on gets for this page before opening any original. */
      reserveReads(max: number): boolean;
      doneBefore(at: number): boolean;
    },
  ): Promise<{ done: boolean; cursor: OriginalsCursor; processed: number; error?: ArchiveFailure }> {
    const { feed, singlePerStep, packedPerStep, readAhead = 1 } = this.spec;
    const io = archiveIO(deadline), prefix = `raw/v1/${cursor.partition}/${feed}/`;
    const dayStart = Date.parse(cursor.partition + 'T00:00:00Z');
    const cursorTime = cursor.after?.startsWith(prefix) && /^(\d{13})-/.exec(cursor.after.slice(prefix.length));
    const from = Math.max(dayStart, range.from, cursorTime ? Number(cursorTime[1]) : 0);
    // A bare time sorts before both kinds of key at the quarter boundary.
    const startAfter = prefix + quarter(from);
    const next = { ...cursor };
    let processed = 0, singles = 0, getLimit = 2 * singlePerStep;
    const stopped = (error?: ArchiveFailure) => ({ done: false, cursor: next, processed, error });
    const get: Get = (key, cap) => this.get(key, cap, io);
    try {
      let listing = await io(() => this.bucket.list({ prefix, startAfter, limit: 1000 }));
      const objects = [...listing.objects];
      let lastKey = objects.at(-1)?.key ?? prefix;
      const complete = (at: number) => !listing.truncated || lastKey >= prefix + (quarter(at) + RAW_PACK_QUARTER_MS) + '-';
      // The first quarter that holds anything must be whole, or a crowded one would never be read at all.
      const first = Math.max(from, Number(/^\d{13}/.exec(objects[0]?.key.slice(prefix.length) ?? '')?.[0] ?? 0));
      while (quarter(first) <= quarter(range.to) && !complete(first) && listing.objects.length) {
        if (!listMore()) return stopped();
        const after = lastKey;
        listing = await io(() => this.bucket.list({ prefix, startAfter: after, limit: 1000 }));
        objects.push(...listing.objects);
        lastKey = objects.at(-1)!.key;
      }
      const quarters = new Map<number, Map<string, Candidate>>();
      const unused = (row: Receipt) => row.at >= from && row.at <= range.to && (!next.after || row.position > next.after);
      for (const { key } of objects) {
        if (!key.startsWith(prefix)) continue;
        const name = key.slice(prefix.length), pack = RAW_PACK_NAME.exec(name), single = pack ? null : this.key.exec(name);
        const at = Number((pack ?? single)?.[1]);
        if (!Number.isFinite(at) || utcDate(at) !== cursor.partition || at > range.to || !complete(at)) continue;
        const clock = quarter(at);
        let files = quarters.get(clock);
        if (!files) quarters.set(clock, files = new Map());
        if (pack) {
          const last = Number(pack[2]);
          if (Math.max(at, last) >= from && !next.bad?.includes(pack[3]!)) files.set(key, { position: `${prefix}${Math.max(at, from)}-`,
            pack: { key, first: at, last, hash: pack[3]! } });
        } else if (single) {
          // Either half in the listing is enough to look for both objects.
          const row = this.receipt(prefix, at, single[2]!);
          if (unused(row)) files.set(row.position, { position: row.position, row });
        }
      }
      if (options) {
        // Normal quarter-hour packs hold 30 answers, so a step opens at most three. Count only the
        // quarters it can reach: a single file later in the day must not reserve reads now.
        let packs = 0, singles = 0;
        for (const files of quarters.values()) {
          for (const entry of files.values()) {
            if ('pack' in entry) packs++; else singles++;
          }
          if (packs >= 3 || singles >= singlePerStep) break;
        }
        getLimit = Math.min(getLimit, Math.min(3, packs) + 2 * singles);
        if (getLimit && !options.reserveReads(getLimit)) return stopped();
      }
      // Gets already promised to files that are open or being read. A single file promises two.
      let promised = 0;
      for (const [clock, files] of quarters) {
        const reading = new Map<string, Promise<Original<T>>>();
        const queue = [...files.values()].sort((a, b) => a.position < b.position ? 1 : a.position > b.position ? -1 : 0);
        const enqueue = (rest: Iterator<PackedReceipt>) => {
          const item = rest.next();
          if (item.done) return;
          const { row, answer } = item.value;
          const index = queue.findIndex(candidate => candidate.position <= row.position);
          queue.splice(index < 0 ? queue.length : index, 0, { position: row.position, row, packed: { answer, rest } });
        };
        /** Starts reading the next single files, in order, within the reads this step has paid for. */
        const startReading = (first: Candidate) => {
          for (let i = queue.length; i >= 0 && reading.size < readAhead; i--) {
            const item = i === queue.length ? first : queue[i]!;
            if ('pack' in item) return;
            if (item.packed || !unused(item.row) || reading.has(item.position)) continue;
            if (singles >= singlePerStep || promised + 2 > getLimit) return;
            singles++;
            promised += 2;
            const value = this.read(item.row, get, io);
            // A step can stop before it takes a file it began to read; that read's failure is then nobody's.
            value.catch(() => {});
            reading.set(item.position, value);
          }
        };
        while (queue.length) {
          if (performance.now() >= deadline) return stopped();
          const candidate = queue.pop()!;
          if (options?.doneBefore(Number(candidate.position.slice(prefix.length, prefix.length + 13)))) {
            return { done: true, cursor: next, processed };
          }
          if ('pack' in candidate) {
            if (processed >= (options ? packedPerStep : singlePerStep) || promised >= getLimit) return stopped();
            promised++;
            // A pack's first time is a lower bound. Its actual next answer joins the merge after the read.
            // Every pack still being read stays whole in memory. The writer never overlaps packs, so past one full pack
            // of them something is wrong: say so and leave the rest closed, before a Worker's 128 MB runs out (CodeRabbit, #587).
            const held = queue.reduce((sum, item) => sum + ('row' in item && item.packed ? item.packed.answer.gzip.buffer.byteLength : 0), 0);
            const answers = held >= RAW_PACK_MAX_BYTES ? 'too-many' : await this.openPack(candidate.pack, get, io);
            if (typeof answers !== 'string') enqueue(this.packedReceipts(prefix, answers, unused));
            else {
              // Reported at once: whatever this pack still held from here on is lost. `bad` keeps it from being opened again.
              if (performance.now() >= deadline) return stopped();
              if (!await take(Math.max(candidate.pack.first, from), answers)) return stopped();
              processed++;
              next.bad = [...next.bad ?? [], candidate.pack.hash];
              if (!next.after || candidate.position > next.after) next.after = candidate.position;
            }
            continue;
          }
          const { row, packed } = candidate;
          if (unused(row)) {
            // The clock stands still while a Worker computes, so packed answers need a count of their own too.
            if (processed >= (packed || options ? packedPerStep : singlePerStep)) return stopped();
            if (!packed) startReading(candidate);
            const started = packed ? undefined : reading.get(row.position);
            if (!packed && !started) return stopped();
            reading.delete(row.position);
            const answer = packed?.answer;
            const value = answer ? await this.verify(row, answer.manifest, async () => answer.gzip, io) : await started!;
            if (performance.now() >= deadline) return stopped();
            if (!await take(row.at, value)) return stopped();
            processed++;
            next.after = row.position;
          } else if (!packed) reading.delete(row.position); // A pack held the same answer.
          if (packed) enqueue(packed.rest);
        }
        // This quarter is used up. A bare next quarter sorts after all its files, so its packs are not opened again.
        if (clock + RAW_PACK_QUARTER_MS - 1 <= range.to) {
          next.after = prefix + (clock + RAW_PACK_QUARTER_MS) + '-';
          delete next.bad;
        }
      }
      if (complete(Math.min(range.to, dayStart + 86_400_000 - 1))) {
        if (cursor.partition === utcDate(range.to)) return { done: true, cursor: next, processed };
        return { done: false, cursor: { partition: nextOriginalPartition(cursor.partition) }, processed };
      }
      return stopped(processed || next.after !== cursor.after ? undefined : new ArchiveFailure('archive-retry'));
    } catch (failure) {
      if (!(failure instanceof ArchiveFailure)) throw failure;
      return stopped(failure);
    }
  }

  private async get(key: string, cap: number, io: IO) {
    const file = await io(() => this.bucket.get(key));
    if (!file) return null;
    if (!integer(file.size) || file.size < 1 || file.size > cap) return;
    const bytes = await io(() => file.arrayBuffer());
    if (bytes.byteLength === file.size) return new Uint8Array(bytes);
  }

  private async openPack(pack: Pack, get: Get, io: IO): Promise<PackedAnswer[] | RawOriginalError> {
    const bytes = await get(pack.key, RAW_PACK_MAX_BYTES);
    if (bytes === null) return 'bundle-missing';
    if (!bytes) return 'bundle-invalid';
    if (await io(() => sha256BytesHex(bytes)) !== pack.hash) return 'checksum-mismatch';
    try {
      const { feed, answers } = readRawPack(bytes);
      if (feed !== this.spec.feed || answers[0]!.manifest.receivedAt !== pack.first || answers.at(-1)!.manifest.receivedAt !== pack.last
        || quarter(pack.first) !== quarter(pack.last)) return 'bundle-invalid';
      return answers;
    } catch { return 'bundle-invalid'; }
  }

  private *packedReceipts(prefix: string, answers: PackedAnswer[], unused: (row: Receipt) => boolean): Generator<PackedReceipt> {
    for (const answer of answers) {
      const row = this.receipt(prefix, answer.manifest.receivedAt, answer.manifest.sha256);
      if (unused(row)) yield { row, answer };
    }
  }

  private async read(row: Receipt, get: Get, io: IO): Promise<Original<T>> {
    const manifest = await get(row.position, 4096);
    if (manifest === null) return 'manifest-missing';
    if (!manifest) return 'bundle-invalid';
    let info;
    try { info = object(decodeOriginalJson(manifest)); } catch { return 'bundle-invalid'; }
    return this.verify(row, info, () => get(row.position.slice(0, -MANIFEST.length), this.spec.maxRaw + 65_536), io);
  }

  private async verify(row: Receipt, info: Record<string, unknown> | undefined,
    getGzip: () => Promise<Uint8Array<ArrayBuffer> | null | undefined>, io: IO): Promise<Original<T>> {
    if (!info || info.v !== 1 || info.feed !== this.spec.feed || info.count !== 1 || info.receivedAt !== row.at
      || !this.spec.validTimestamp(info.upstreamHeaderTimestamp) || info.label !== undefined || !integer(info.rawBytes)
      || info.rawBytes < 1 || info.rawBytes > this.spec.maxRaw || !integer(info.gzipBytes)
      || !/^[a-f0-9]{64}$/.test(String(info.gzipSHA256))) return 'bundle-invalid';
    if (info.sha256 !== row.hash) return 'checksum-mismatch';
    const gzip = await getGzip();
    if (gzip === null) return 'bundle-missing';
    if (!gzip || gzip.byteLength > this.spec.maxRaw + 65_536 || gzip.byteLength !== info.gzipBytes) return 'bundle-invalid';
    if (await io(() => sha256BytesHex(gzip)) !== info.gzipSHA256) return 'checksum-mismatch';
    let raw;
    try { raw = await gunzipCapped(gzip, info.rawBytes, read => io(() => read().catch(() => { throw new Error('gzip-invalid'); })), true); }
    catch (error) {
      if (error instanceof ArchiveFailure && error.reason === 'step-limit') throw error;
      return 'bundle-invalid';
    }
    if (raw.byteLength !== info.rawBytes || await io(() => sha256BytesHex(raw)) !== row.hash) return 'checksum-mismatch';
    try {
      return this.spec.decode(raw, row.at, info.upstreamHeaderTimestamp) ?? 'bundle-invalid';
    } catch { return 'bundle-invalid'; }
  }
}

