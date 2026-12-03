import { createHash } from 'node:crypto';
// Dale's schedule label (ds.meta.feedVersion, 12 hex characters). A new NJ Transit file keeps the
// original label: the first 12 characters of the file's SHA-256. When the same file is rebuilt only
// because Dale's line list changed (Jeff, Dec 3, 2026: "the server change. Yeah, do it."), the label
// also covers the schedule's sorted route list, so history, geometry and rollover checks never see two
// different schedules under one label. Both forms can be recomputed from the file and the schedule.
export const sourceLabel = (sourceSHA256) => sourceSHA256.slice(0, 12);
/** Sorted, de-duplicated route short names of a built schedule. */
export const routeList = (ds) => [...new Set(ds.routes.map((r) => r.shortName))].sort();
export function lineListLabel(sourceSHA256, ds) {
  return createHash('sha256').update(`dale-line-list-v1\n${sourceSHA256}\n${routeList(ds).join(',')}`).digest('hex').slice(0, 12);
}
/** True when this schedule was built from this exact NJ Transit file, under either label form. */
export function labelFitsSource(ds, sourceSHA256) {
  return /^[a-f0-9]{64}$/.test(sourceSHA256) && (ds.meta.feedVersion === sourceLabel(sourceSHA256) || ds.meta.feedVersion === lineListLabel(sourceSHA256, ds));
}
/** True for the line-list form only (the geometry file marks it so riders' devices accept it). */
export const isLineListLabel = (ds, sourceSHA256) => ds.meta.feedVersion !== sourceLabel(sourceSHA256) && labelFitsSource(ds, sourceSHA256);
