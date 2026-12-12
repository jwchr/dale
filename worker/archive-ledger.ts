import type { HistorySql } from './history-journal';

const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);

// The shared guard includes 34 UTC date buckets for in-flight and billing-window margin.
export function archiveUsage(sql: HistorySql, now: number) {
  const row = sql.exec('SELECT COALESCE(SUM(class_a),0) AS a,COALESCE(SUM(class_b),0) AS b FROM dale_archive_days WHERE day>=?',
    utcDay(now - 33 * 86_400_000)).toArray()[0]!;
  return { a: Number(row.a), b: Number(row.b) };
}

/** Call within the same synchronous check/reservation sequence, before any R2 I/O. */
export function debitArchiveUsage(sql: HistorySql, now: number, a: number, b: number) {
  sql.exec('INSERT INTO dale_archive_days(day,class_a,class_b) VALUES(?,?,?) ON CONFLICT(day) DO UPDATE SET class_a=class_a+excluded.class_a,class_b=class_b+excluded.class_b',
    utcDay(now), a, b);
}
