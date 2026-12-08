// Minimal readers for the Census shapefiles Dale builds from (towns, counties). No packages.
/** Rows of a dBASE (.dbf) attribute table, trimmed strings keyed by field name. */
export function readDbf(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const count = dv.getUint32(4, true), headerLen = dv.getUint16(8, true), recordLen = dv.getUint16(10, true);
  const fields = [];
  for (let o = 32; buf[o] !== 0x0d; o += 32) {
    fields.push({ name: new TextDecoder().decode(buf.subarray(o, o + 11)).replace(/\0.*$/s, ''), len: buf[o + 16] });
  }
  const dec = new TextDecoder('utf-8'), rows = [];
  for (let i = 0; i < count; i++) {
    let o = headerLen + i * recordLen + 1; const row = {};
    for (const f of fields) { row[f.name] = dec.decode(buf.subarray(o, o + f.len)).trim(); o += f.len; }
    rows.push(row);
  }
  return rows;
}
/** Polygon shapes (type 5) of an ESRI .shp file, each a list of rings of [x, y]. */
export function readShp(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const end = dv.getInt32(24, false) * 2, shapes = [];
  for (let o = 100; o < end;) {
    const len = dv.getInt32(o + 4, false) * 2, c = o + 8, type = dv.getInt32(c, true);
    if (type !== 5) throw new Error(`Unexpected shape type ${type}`);
    const numParts = dv.getInt32(c + 36, true), numPoints = dv.getInt32(c + 40, true);
    const starts = []; for (let p = 0; p < numParts; p++) starts.push(dv.getInt32(c + 44 + p * 4, true));
    const pts = c + 44 + numParts * 4, rings = [];
    for (let p = 0; p < numParts; p++) {
      const ring = [];
      for (let k = starts[p]; k < (p + 1 < numParts ? starts[p + 1] : numPoints); k++) ring.push([dv.getFloat64(pts + k * 16, true), dv.getFloat64(pts + k * 16 + 8, true)]);
      rings.push(ring);
    }
    shapes.push(rings); o = c + len;
  }
  return shapes;
}
