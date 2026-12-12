import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { archiveUsage, debitArchiveUsage } from '../../worker/archive-ledger';
import { sha256BytesHex } from '../../worker/archive-digest';
import { BodyTooLarge, gunzipCapped, readCapped } from '../../worker/bounded-body';

it('shares 34 UTC day buckets and charges both archive operation classes', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE dale_archive_days (day TEXT PRIMARY KEY, class_a INTEGER, class_b INTEGER)');
    const sql = { databaseSize: 4096, exec(query: string, ...params: (number | string | null)[]) {
      const rows = db.prepare(query).all(...params);
      return { toArray: () => rows };
    } };
    const now = Date.parse('2026-12-11T00:00:00Z'), day = 86_400_000;
    debitArchiveUsage(sql, now - 34 * day, 900, 900);
    debitArchiveUsage(sql, now - 33 * day, 1, 2);
    debitArchiveUsage(sql, now - 1, 2, 3);
    debitArchiveUsage(sql, now, 3, 4);
    debitArchiveUsage(sql, now, 1, 0);
    expect(archiveUsage(sql, now)).toEqual({ a: 7, b: 9 });
    expect(archiveUsage(sql, now + day)).toEqual({ a: 6, b: 7 });
    const raw = new TextEncoder().encode('synthetic archive data');
    expect(await sha256BytesHex(raw)).toBe(createHash('sha256').update(raw).digest('hex'));
  } finally { db.close(); }
});

it('keeps exact capped bytes and cancels a stream immediately on overflow', async () => {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(Uint8Array.of(1, 2, 3)); },
    cancel() { cancelled = true; },
  });
  await expect(readCapped(stream, 2)).rejects.toBeInstanceOf(BodyTooLarge);
  expect(cancelled).toBe(true);
  expect(stream.locked).toBe(false);

  const plain = new Uint8Array([0, 255, 5]), gzip = new Uint8Array(gzipSync(plain));
  await expect(gunzipCapped(gzip.buffer, 3)).resolves.toEqual(plain);
  await expect(gunzipCapped(gzip.buffer, 2)).rejects.toBeInstanceOf(BodyTooLarge);
});
