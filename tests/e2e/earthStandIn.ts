import type { Page } from '@playwright/test';

/** A made-up piece of ground in Google's format (3D Tiles 1.1, one glTF file): 500 m of gray field at the given height, a red cross with 12 m arms
 *  on the exact spot, and a blue block 12 m high, 30 m east of it. As at Google's, a coarse flat piece of the whole globe comes first, 17 km
 *  under the ground. No picture of Google's is kept anywhere. */
const A = 6378137, E2 = 6.69437999014e-3, rad = (d: number) => d * Math.PI / 180;
type V = [number, number, number];
function ecef(lat: number, lon: number, h: number): V {
  const n = A / Math.sqrt(1 - E2 * Math.sin(rad(lat)) ** 2);
  return [(n + h) * Math.cos(rad(lat)) * Math.cos(rad(lon)), (n + h) * Math.cos(rad(lat)) * Math.sin(rad(lon)), (n * (1 - E2) + h) * Math.sin(rad(lat))];
}
export function standIn(lat: number, lon: number, height: number) {
  const o = ecef(lat, lon, height), sl = Math.sin(rad(lon)), cl = Math.cos(rad(lon)), sp = Math.sin(rad(lat)), cp = Math.cos(rad(lat));
  // East, north, up in Google's axes, then turned to glTF's own (y up).
  const place = ([e, n, u]: V): V => { const x = -sl * e - sp * cl * n + cp * cl * u, y = cl * e - sp * sl * n + cp * sl * u, z = cp * n + sp * u; return [x, z, -y]; };
  let points: number[] = [], colors: number[] = [];
  const quad = (corners: [V, V, V, V], color: V) => { for (const i of [0, 1, 2, 0, 2, 3]) { points.push(...place(corners[i]!)); colors.push(...color); } };
  const slab = (e1: number, n1: number, e2: number, n2: number, u: number, color: V) => quad([[e1, n1, u], [e2, n1, u], [e2, n2, u], [e1, n2, u]], color);
  const pack = () => {
    const count = points.length / 3, bin = Buffer.from(new Float32Array([...points, ...colors]).buffer), half = points.length * 4;
    const axis = (i: number) => points.filter((_, at) => at % 3 === i);
    const json = Buffer.from(JSON.stringify({ asset: { version: '2.0', copyright: 'Stand-in Survey;Stand-in Photos' }, extensionsUsed: ['KHR_materials_unlit'], scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0, COLOR_0: 1 }, material: 0 }] }], materials: [{ extensions: { KHR_materials_unlit: {} }, pbrMetallicRoughness: { metallicFactor: 0 } }],
      accessors: [{ bufferView: 0, componentType: 5126, count, type: 'VEC3', min: [0, 1, 2].map(i => Math.min(...axis(i))), max: [0, 1, 2].map(i => Math.max(...axis(i))) }, { bufferView: 1, componentType: 5126, count, type: 'VEC3' }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: half }, { buffer: 0, byteOffset: half, byteLength: half }], buffers: [{ byteLength: bin.length }] }));
    const text = Buffer.concat([json, Buffer.alloc((4 - json.length % 4) % 4, 0x20)]), head = Buffer.alloc(20), mid = Buffer.alloc(8);
    head.write('glTF', 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(28 + text.length + bin.length, 8); head.writeUInt32LE(text.length, 12); head.write('JSON', 16);
    mid.writeUInt32LE(bin.length, 0); mid.write('BIN\0', 4);
    points = []; colors = [];
    return Buffer.concat([head, text, mid, bin]);
  };
  slab(-60_000, -60_000, 60_000, 60_000, -17_000, [0.2, 0.4, 0.2]);
  const globe = pack();
  slab(-250, -250, 250, 250, 0, [0.5, 0.5, 0.5]);
  slab(-12, -1, 12, 1, 0.05, [1, 0, 0]); slab(-1, -12, 1, 12, 0.05, [1, 0, 0]);
  const blue: V = [0.1, 0.2, 1], dark: V = [0, 0.1, 0.6];
  slab(25, -10, 45, 10, 12, blue);
  quad([[25, -10, 0], [45, -10, 0], [45, -10, 12], [25, -10, 12]], dark); quad([[25, 10, 0], [25, -10, 0], [25, -10, 12], [25, 10, 12]], dark);
  quad([[45, -10, 0], [45, 10, 0], [45, 10, 12], [45, -10, 12]], dark); quad([[45, 10, 0], [25, 10, 0], [25, 10, 12], [45, 10, 12]], dark);
  const glb = pack();
  const cube = (half: number) => ({ box: [0, 0, 0, half, 0, 0, 0, half, 0, 0, 0, half] }), uri = (name: string) => ({ uri: `/v1/3dtiles/datasets/Stand/files/${name}.glb?session=made-up` });
  const root = { asset: { version: '1.1' }, geometricError: 100_000, root: { boundingVolume: cube(60_000), transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, ...o, 1], geometricError: 50_000, refine: 'REPLACE',
    children: [{ boundingVolume: cube(60_000), geometricError: 10_000, content: uri('Globe'), children: [{ boundingVolume: cube(400), geometricError: 0, content: uri('In') }] }] } };
  return { root, glb, globe };
}

/** Someone signed in, with Dale's server handing out the stand-in. Returns what the phone asked for. */
export async function standInEarth(page: Page, lat: number, lon: number, height: number, answer: { root?: number; tile?: number; streetsAfter?: number } = {}, member = true) {
  const { root, glb, globe } = standIn(lat, lon, height), asked = { roots: 0, tiles: [] as string[], google: 0 }, cors = { 'access-control-allow-origin': '*' };
  if (member) await page.addInitScript(() => localStorage.setItem('dale.charge.key.v1', 'made-up-sign-in-key-000000'));
  await page.route('https://tile.googleapis.com/**', route => { asked.google++; return route.abort(); });
  await page.route('**/v1/earth/root', route => { asked.roots++; return answer.root ? route.fulfill({ status: answer.root, json: { error: 'earth_day' }, headers: cors })
    : route.fulfill({ json: { until: Date.now() + 3 * 3_600_000, pass: 'made-up-pass', root }, headers: cors }); });
  await page.route('**/v1/earth/tile/**', async route => {
    const url = route.request().url(), whole = url.includes('/Globe.glb');
    asked.tiles.push(url);
    if (answer.tile) return route.fulfill({ status: answer.tile, headers: cors });
    // The street comes well after the globe, as on a phone's signal: until then the globe is all there is to stand on.
    if (!whole) await new Promise(done => setTimeout(done, answer.streetsAfter ?? 1500));
    return route.fulfill({ body: whole ? globe : glb, contentType: 'model/gltf-binary', headers: cors });
  });
  return asked;
}
