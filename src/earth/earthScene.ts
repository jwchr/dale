import { TilesRenderer } from '3d-tiles-renderer/three';
import { GLTFExtensionsPlugin } from '3d-tiles-renderer/three/plugins';
import { MercatorCoordinate, type CustomLayerInterface, type Map as MapLibreMap } from 'maplibre-gl';
import { BoxGeometry, BufferAttribute, type BufferGeometry, CanvasTexture, Color, GreaterDepth, Matrix4, Mesh, MeshBasicMaterial, PerspectiveCamera, PlaneGeometry, Raycaster, Scene, Sprite, SpriteMaterial, SRGBColorSpace, Vector3, WebGLRenderer } from 'three';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { FleetVehicle2 } from '../domain/fleet';
import { drawSign, REAL_SIZE, signName } from '../ui/liveMapUpClose';
import { vehicleParts } from '../ui/vehicleShape';
import { tileAddress, type EarthOpening } from './opening';

/** A vehicle in view: where it is drawn, the way it faces, its sign's colors, whether it is the one being followed, and whether its street runs underground. */
export interface EarthVehicle { key: string; kind: FleetVehicle2['kind']; lat: number; lon: number; heading: number; color: string; ink: string; route: string; mine: boolean; tunnel?: boolean }
export interface EarthScene {
  layer: CustomLayerInterface;
  show(vehicles: readonly EarthVehicle[]): void;
  /** The vehicle whose body or sign is under a tap. */
  at(point: { x: number; y: number }): string | undefined;
  /** What it cost so far, for the trial. */
  spent: { tiles: number; bytes: number; frames: number; slowest: number };
}

const ROOT = 'https://tile.googleapis.com/v1/3dtiles/root.json';
export const EARTH_LAYER = 'google-3d';
/** Google's own advice for these tiles is 20; a phone's small screen hides the rest. */
const DETAIL = 20;
const MEGABYTE = 1024 * 1024;
/** Further than this from the spot the scene is built around, the curve of the earth shows: build it around a new one. */
const MOVE_SPOT_M = 400;
/** Sea level around New York is about 33 m under the height Google measures from. */
const FIRST_GROUND = -20;
/** New Jersey's and New York's ground, from below the sea to High Point, by the same measure. Google first sends the whole globe in a few flat
 *  pieces, 17 km under the street here: taken for the ground, they pulled the camera down after them and nothing was ever in view again. */
const LOWEST_GROUND = -70, HIGHEST_GROUND = 600;
/** Google has no ground in the middle of the view for this many looks, a second apart, with nothing on its way: the photos come back. */
const EMPTY_LOOKS = 5;
const FAILURES = 12;
/** No ground by then: a weak signal, or Google is down. The photos stay, and nothing keeps drawing for a scene that will not come. */
const GROUND_WITHIN_MS = 25_000;
/** The share of the tiles in view that must be there before the scene takes the map's place. */
const MOSTLY = 0.9;
const SKY = [0.74, 0.83, 0.92] as const;
const rad = (degrees: number) => degrees * Math.PI / 180;

/** Google's 3D scene as one layer of the live map, so the map's camera, fingers and buttons work on it as before.
 *  Dale's own vehicles stand in it on Google's ground. */
export function createEarthScene({ map, api, opening, onShown, onCredits, onFailed }: {
  map: MapLibreMap; api: string; opening: EarthOpening; onShown(): void; onCredits(credits: string): void; onFailed(): void;
}): EarthScene {
  const scene = new Scene(), camera = new PerspectiveCamera(), tiles = new TilesRenderer(ROOT), spent = { tiles: 0, bytes: 0, frames: 0, slowest: 0 };
  camera.matrixAutoUpdate = false; camera.matrixWorldAutoUpdate = false;
  const opened = performance.now();
  let renderer: WebGLRenderer | undefined, spot: { lat: number; lon: number } | undefined, ground = FIRST_GROUND, groundKnown = false, failures = 0, shown = false, credits = '', lastSample = 0, looks = 0, empty = 0, gone = false;
  const draco = new DRACOLoader();
  tiles.registerPlugin(new GLTFExtensionsPlugin({ dracoLoader: draco, autoDispose: false }));
  tiles.registerPlugin({ name: 'DALE_EARTH', fetchData: async (url: string, { signal }: RequestInit) => {
    if (url === ROOT) return JSON.parse(opening.root);
    const answer = await fetch(tileAddress(api, url, opening), { signal, credentials: 'omit', redirect: 'error' });
    if (answer.ok) { spent.tiles++; spent.bytes += Number(answer.headers.get('content-length')) || 0; }
    return answer;
  } } as never);
  tiles.errorTarget = DETAIL;
  tiles.lruCache.minBytesSize = 120 * MEGABYTE; tiles.lruCache.maxBytesSize = 180 * MEGABYTE;
  tiles.setCamera(camera);
  scene.add(tiles.group);
  const again = () => { if (!gone) map.triggerRepaint(); };
  const names = new Map<string, number>();
  const credit = (line: string, add: number) => { for (const name of line.split(';').map(part => part.trim()).filter(Boolean)) {
    const count = (names.get(name) ?? 0) + add;
    if (count > 0) names.set(name, count); else names.delete(name);
  } };
  tiles.addEventListener('needs-update', again);
  tiles.addEventListener('load-model', () => { failures = 0; again(); });
  tiles.addEventListener('load-error', () => { if (++failures >= FAILURES && !gone) onFailed(); });
  tiles.addEventListener('tile-visibility-change', event => {
    const { tile, visible } = event as unknown as { tile: { engineData?: { metadata?: { asset?: { copyright?: string } } } }; visible: boolean };
    credit(tile.engineData?.metadata?.asset?.copyright ?? '', visible ? 1 : -1);
  });

  const placeAround = (lat: number, lon: number) => {
    spot = { lat, lon };
    tiles.ellipsoid.getEastNorthUpFrame(rad(lat), rad(lon), 0, tiles.group.matrix);
    tiles.group.matrix.invert().decompose(tiles.group.position, tiles.group.quaternion, tiles.group.scale);
    tiles.group.updateMatrixWorld(true);
  };
  /** East, north and up of the scene's spot, in meters. */
  const local = (lat: number, lon: number, height: number, into = new Vector3()) =>
    tiles.ellipsoid.getCartographicToPosition(rad(lat), rad(lon), height, into).applyMatrix4(tiles.group.matrixWorld);

  // Behind a tree or a house the followed vehicle still shows through, and one in a tunnel is drawn faint all over, not as if it drove on the river.
  // All see-through, to be drawn in this order after Google's scene: the part that is hidden, the shadow, the vehicle itself, the signs.
  const HIDDEN = 1, SHADOW = 2, BODY = 3, SIGN = 4;
  const paint = new MeshBasicMaterial({ vertexColors: true, transparent: true }), faint = { vertexColors: true, transparent: true, opacity: 0.45, depthWrite: false };
  const hidden = new MeshBasicMaterial({ ...faint, depthFunc: GreaterDepth }), underground = new MeshBasicMaterial({ ...faint, depthTest: false }), shade = new MeshBasicMaterial({ color: '#000000', transparent: true, opacity: 0.4, depthWrite: false }), patch = new PlaneGeometry(1.35, 1.06).translate(0, 0, 0.04), shapes = new Map<string, BufferGeometry>(), pictures = new Map<string, SpriteMaterial>();
  interface Shown { vehicle: EarthVehicle; body: Mesh; behind: Mesh; shadow: Mesh; sign: Sprite; up?: number }
  const standing = new Map<string, Shown>();
  const shapeOf = (kind: EarthVehicle['kind'], color: string) => {
    const name = `${kind}|${color}`, had = shapes.get(name);
    if (had) return had;
    const parts = vehicleParts(kind, color).map(({ from, to, halfWide, base: low, height, color: painted }) => {
      const box = new BoxGeometry(halfWide * 2, to - from, height - low);
      box.translate(0, (from + to) / 2, (low + height) / 2);
      // Sides turned from the sun are darker, as on the photos: the sun stands in the south.
      const faces = box.getAttribute('normal'), tints = new Float32Array(faces.count * 3), tint = new Color(painted);
      for (let i = 0; i < faces.count; i++) {
        const light = faces.getZ(i) > 0.5 ? 1 : 0.72 + 0.08 * faces.getX(i);
        tints.set([tint.r * light, tint.g * light, tint.b * light], i * 3);
      }
      box.setAttribute('color', new BufferAttribute(tints, 3));
      return box;
    });
    const whole = mergeGeometries(parts)!;
    for (const part of parts) part.dispose();
    shapes.set(name, whole);
    return whole;
  };
  const pictureOf = (vehicle: EarthVehicle) => {
    const name = signName(vehicle), had = pictures.get(name);
    if (had) return had;
    const drawing = drawSign(name, 2)!, canvas = document.createElement('canvas');
    canvas.width = drawing.width; canvas.height = drawing.height;
    canvas.getContext('2d')!.putImageData(drawing, 0, 0);
    const picture = new CanvasTexture(canvas);
    picture.colorSpace = SRGBColorSpace;
    const material = new SpriteMaterial({ map: picture, sizeAttenuation: false, depthTest: false, transparent: true });
    pictures.set(name, material);
    return material;
  };

  const down = new Raycaster(), from = new Vector3(), below = new Vector3(0, 0, -1);
  /** The height of Google's ground at a place: the lowest of three looks down across the vehicle, so a tree or a lamp over one side does not lift it. */
  const groundAt = (at: Vector3, heading: number): number | undefined => {
    let lowest: number | undefined;
    for (const side of [-3, 0, 3]) {
      from.set(at.x + side * Math.cos(rad(heading)), at.y - side * Math.sin(rad(heading)), 1500);
      down.set(from, below);
      const [hit] = down.intersectObject(tiles.group, true);
      if (hit && hit.point.z > LOWEST_GROUND && hit.point.z < HIGHEST_GROUND && (lowest === undefined || hit.point.z < lowest)) lowest = hit.point.z;
    }
    return lowest;
  };

  const flat = new Matrix4(), project = new Matrix4(), unproject = new Matrix4(), point = new Vector3();
  /** One look at the ground at a time: the followed vehicle's every other time, the rest in turn. */
  const feelGround = () => {
    const now = performance.now();
    if (now - lastSample < 120 || !tiles.visibleTiles.size) return;
    lastSample = now; looks++;
    const all = [...standing.values()], mine = all.find(({ vehicle }) => vehicle.mine), one = mine && looks % 2 ? mine : all[(looks >> 1) % Math.max(1, all.length)];
    if (one) {
      const found = groundAt(local(one.vehicle.lat, one.vehicle.lon, 0, point), one.vehicle.heading);
      if (found !== undefined) one.up = one.up === undefined ? found : one.up + (found - one.up) * 0.5;
    }
    // The map's own flat ground is laid at the height of the followed vehicle's street, a little at a time.
    // Someone who moved the map away before the streets came follows none: then the middle of the view gives it, once.
    const { lng, lat } = map.getCenter(), level = mine ? mine.up : groundKnown ? undefined : groundAt(local(lat, lng, 0, point), 0);
    if (level === undefined) return;
    ground = groundKnown ? ground + (level - ground) * 0.3 : level; groundKnown = true;
    if (all.some(({ up }) => up === undefined) || Math.abs(level - ground) > 0.05) again();
  };

  // On its own clock: a still map draws nothing new, and would keep an empty sky for good.
  const watch = setInterval(() => {
    const { lng, lat } = map.getCenter();
    empty = shown && tiles.loadProgress === 1 && groundAt(local(lat, lng, 0, point), 0) === undefined ? empty + 1 : 0;
    if (empty >= EMPTY_LOOKS) onFailed();
  }, 1000);
  const layer: CustomLayerInterface = {
    id: EARTH_LAYER, type: 'custom', renderingMode: '3d',
    onAdd(_, gl) {
      renderer = new WebGLRenderer({ canvas: map.getCanvas(), context: gl, antialias: true });
      renderer.autoClear = false;
    },
    render(gl, { defaultProjectionData, projectionMatrix }) {
      if (!renderer || gone) return;
      const started = performance.now(), { lng, lat } = map.getCenter();
      if (!spot || Math.hypot((lat - spot.lat) * 111_320, (lng - spot.lon) * 111_320 * Math.cos(rad(lat))) > MOVE_SPOT_M) placeAround(lat, lng);
      const here = MercatorCoordinate.fromLngLat([spot!.lon, spot!.lat]), size = here.meterInMercatorCoordinateUnits();
      flat.makeTranslation(here.x, here.y, 0).multiply(new Matrix4().makeScale(size, -size, size)).multiply(new Matrix4().makeTranslation(0, 0, -ground));
      project.fromArray(projectionMatrix as unknown as number[]);
      camera.projectionMatrix.copy(project);
      camera.projectionMatrixInverse.copy(project).invert();
      camera.matrixWorldInverse.copy(unproject.copy(project).invert()).multiply(new Matrix4().fromArray(defaultProjectionData.mainMatrix as unknown as number[])).multiply(flat);
      camera.matrixWorld.copy(camera.matrixWorldInverse).invert();
      const { clientWidth, clientHeight } = map.getCanvas();
      tiles.setResolution(camera, clientWidth, clientHeight);
      tiles.update();
      feelGround();
      if (!groundKnown) { if (performance.now() - opened > GROUND_WITHIN_MS) onFailed(); else again(); }
      const tall = 2 / (clientHeight * project.elements[5]!);
      for (const { vehicle, body, behind, shadow, sign, up } of standing.values()) {
        local(vehicle.lat, vehicle.lon, 0, body.position);
        const { long, wide, tall: high } = REAL_SIZE[vehicle.kind];
        body.position.z = up ?? ground;
        body.rotation.z = -rad(vehicle.heading);
        body.scale.set(wide, long, high);
        body.material = vehicle.tunnel ? underground : paint;
        behind.visible = vehicle.mine && !vehicle.tunnel; shadow.visible = !vehicle.tunnel;
        sign.position.copy(body.position); sign.position.z += high;
        const { width, height } = (sign.material.map as CanvasTexture).image as HTMLCanvasElement;
        sign.scale.set(width / 2 * tall, height / 2 * tall, 1);
        sign.renderOrder = vehicle.mine ? SIGN + 1 : SIGN;
      }
      // Google allows its scene on no screen with another map: it stays out of sight until it covers the view, and from then on it is alone.
      if (!shown && groundKnown && (tiles.loadProgress > MOSTLY || performance.now() - opened > GROUND_WITHIN_MS)) { shown = true; onShown(); }
      if (shown) {
        renderer.resetState();
        gl.clearColor(...SKY, 1);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        renderer.render(scene, camera);
        renderer.resetState();
      }
      const line = [...names].sort((a, b) => b[1] - a[1]).map(([name]) => name).join('; ');
      if (shown && line !== credits) { credits = line; onCredits(line); }
      if (tiles.loadProgress < 1) again();
      spent.frames++; spent.slowest = Math.max(spent.slowest, performance.now() - started);
    },
    onRemove() {
      gone = true; clearInterval(watch);
      tiles.dispose(); draco.dispose(); paint.dispose(); hidden.dispose(); underground.dispose(); shade.dispose(); patch.dispose();
      for (const shape of shapes.values()) shape.dispose();
      for (const picture of pictures.values()) { picture.map?.dispose(); picture.dispose(); }
      renderer?.dispose();
    },
  };
  return {
    layer, spent,
    show(vehicles) {
      // A bus can start on another route under the same key: it is built again, in its new color with its new sign.
      const builtAs = ({ key, kind, color, route }: EarthVehicle) => [key, kind, color, route].join('|'), wanted = new Set(vehicles.map(builtAs));
      for (const [key, { vehicle, body, sign }] of standing) if (!wanted.has(builtAs(vehicle))) { scene.remove(body, sign); standing.delete(key); }
      for (const vehicle of vehicles) {
        const had = standing.get(vehicle.key);
        if (had) { had.vehicle = vehicle; had.sign.material = pictureOf(vehicle); continue; }
        const body = new Mesh(shapeOf(vehicle.kind, vehicle.color), paint), sign = new Sprite(pictureOf(vehicle));
        sign.center.set(0.5, 0);
        const behind = new Mesh(body.geometry, hidden), shadow = new Mesh(patch, shade); // a shadow on the ground sets it down
        body.renderOrder = BODY; behind.renderOrder = HIDDEN; shadow.renderOrder = SHADOW;
        body.add(behind, shadow);
        scene.add(body, sign);
        standing.set(vehicle.key, { vehicle, body, behind, shadow, sign });
      }
    },
    at({ x, y }) {
      const { clientWidth, clientHeight } = map.getCanvas();
      let best: string | undefined, bestD = 26 ** 2;
      for (const [key, { body, sign }] of standing) for (const [thing, rise] of [[body, 0], [sign, 55]] as const) {
        point.copy(thing.position).applyMatrix4(camera.matrixWorldInverse).applyMatrix4(camera.projectionMatrix);
        const d = ((point.x + 1) / 2 * clientWidth - x) ** 2 + ((1 - point.y) / 2 * clientHeight - rise - y) ** 2;
        if (d < bestD) { bestD = d; best = key; }
      }
      return best;
    },
  };
}
