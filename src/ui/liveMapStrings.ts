import type { FleetKind } from '../domain/fleet';

const enKind = { bus: 'Bus', lightrail: 'Light rail', train: 'Train' };
const esKind = { bus: 'Autobús', lightrail: 'Tren ligero', train: 'Tren' };
/** Lists only the kinds that have vehicles, so a kind with none takes no room. */
const listed = (parts: Array<[number, string, string]>, locale: string, and: string) => {
  const shown = parts.filter(([n]) => n > 0);
  const words = (shown.length ? shown : parts.slice(0, 1)).map(([n, one, many]) => `${n.toLocaleString(locale)} ${n === 1 ? one : many}`);
  return words.length > 1 ? `${words.slice(0, -1).join(', ')} ${and} ${words.at(-1)}` : words[0]!;
};

export const liveMapStrings = {
  en: {
    open: 'Live map: every bus', title: 'Live map', zoom: 'Map area', bergen: 'Bergen', north: 'North Jersey', nj: 'All NJ',
    loading: 'Checking for live vehicles…', none: 'No live vehicles right now.',
    counts: ({ bus, lightrail, train }: Record<FleetKind, number>, source: string, time: string) =>
      `${listed([[bus, 'bus', 'buses'], [lightrail, 'light rail car', 'light rail cars'], [train, 'train', 'trains']], 'en-US', 'and')} live · ${source} · newest\u00a0${time}.`,
    estimate: 'Dots keep moving between reports; that part is an estimate.',
    picked: (kind: FleetKind, route: string, seconds: number, source: string) =>
      `${enKind[kind]}${kind === 'train' ? ' · ' : ' '}${route} · ${source} update ${seconds < 120 ? `${seconds} ${seconds === 1 ? 'second' : 'seconds'}` : `${Math.floor(seconds / 60)} minutes`} ago`,
    gone: (kind: FleetKind, route: string, othersLive: boolean) => `${enKind[kind]}${kind === 'train' ? ' · ' : ' '}${route}${othersLive ? ' · not reporting' : ''}`,
    moving: (mph: number) => `Moving · about ${mph} mph`, stopped: 'Stopped', unmeasured: 'Speed not measured yet',
    load: { empty: 'Almost empty', many: 'Many seats open', few: 'Few seats left', full: 'Full' }, stop: 'Stop following',
    failed: "The map can't load right now (no connection yet, or this device can't draw it).",
    locale: {},
  },
  es: {
    open: 'Mapa en vivo: todos los autobuses', title: 'Mapa en vivo', zoom: 'Zona del mapa', bergen: 'Bergen', north: 'Norte de NJ', nj: 'Todo NJ',
    loading: 'Buscando vehículos en vivo…', none: 'Ahora mismo no hay vehículos en vivo.',
    counts: ({ bus, lightrail, train }: Record<FleetKind, number>, source: string, time: string) =>
      `${listed([[bus, 'autobús', 'autobuses'], [lightrail, 'vagón de tren ligero', 'vagones de tren ligero'], [train, 'tren', 'trenes']], 'es-US', 'y')} en vivo · ${source} · más reciente\u00a0${time}`,
    estimate: 'Los puntos se siguen moviendo entre reportes; ese movimiento es una estimación.',
    picked: (kind: FleetKind, route: string, seconds: number, source: string) =>
      `${esKind[kind]}${kind === 'train' ? ' · ' : ' '}${route} · actualización de ${source} hace ${seconds < 120 ? `${seconds} ${seconds === 1 ? 'segundo' : 'segundos'}` : `${Math.floor(seconds / 60)} minutos`}`,
    gone: (kind: FleetKind, route: string, othersLive: boolean) => `${esKind[kind]}${kind === 'train' ? ' · ' : ' '}${route}${othersLive ? ' · sin reportar' : ''}`,
    moving: (mph: number) => `En movimiento · unas ${mph} mph`, stopped: 'Detenido', unmeasured: 'Velocidad aún sin medir',
    load: { empty: 'Casi vacío', many: 'Muchos asientos libres', few: 'Quedan pocos asientos', full: 'Lleno' }, stop: 'Dejar de seguir',
    failed: 'El mapa no puede cargarse ahora (sin conexión o este dispositivo no puede dibujarlo).',
    locale: {
      'Map.Title': 'Mapa',
      'AttributionControl.ToggleAttribution': 'Mostrar u ocultar créditos',
      'NavigationControl.ZoomIn': 'Acercar',
      'NavigationControl.ZoomOut': 'Alejar',
    },
  },
};
