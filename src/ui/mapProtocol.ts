import { addProtocol, setWorkerUrl } from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import { Protocol } from 'pmtiles';

let ready = false;

/** Registers the reader for Dale's own map file once; every map shares it (and what it has already read). */
export function ensureMapProtocol() {
  if (ready) return;
  setWorkerUrl(workerUrl);
  addProtocol('pmtiles', new Protocol().tile);
  ready = true;
}

/**
 * After a failed map: the reader remembers a failed first read of the map file for as long as it lives, so a
 * second try with the same reader can never work. The next map gets a new reader.
 */
export function resetMapProtocol() { ready = false; }
