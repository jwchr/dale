/** Test view of builder output: version 2 paths expanded back into the version 1 per-trip form
 * (same keys and order), so outputs can still be compared with the independent version 1 baselines. */
export function geometryV1(g: any): any {
  if (g?.v !== 2) return g;
  const trips: Record<string, unknown> = {};
  for (const [tripId, pathId] of Object.entries(g.trips)) trips[tripId] = g.paths[pathId as string];
  return { v: 1, feedVersion: g.feedVersion, sourceSHA256: g.sourceSHA256, shapes: g.shapes, trips };
}
