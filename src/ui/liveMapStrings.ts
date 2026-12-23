export const liveMapStrings = {
  en: {
    open: 'Live map: every bus', title: 'Live map', zoom: 'Map area', bergen: 'Bergen', north: 'North Jersey', nj: 'All NJ',
    loading: 'Checking for live vehicles…', none: 'No live vehicles right now.',
    counts: (buses: number, rail: number, source: string, time: string) =>
      `${buses.toLocaleString('en-US')} ${buses === 1 ? 'bus' : 'buses'} and ${rail.toLocaleString('en-US')} light rail ${rail === 1 ? 'car' : 'cars'} live · ${source} · newest\u00a0${time}.`,
    estimate: 'Dots keep moving between reports; that part is an estimate.',
    picked: (kind: 'bus' | 'lightrail', route: string, seconds: number, source: string) =>
      `${kind === 'bus' ? 'Bus' : 'Light rail'} ${route} · ${source} update ${seconds} ${seconds === 1 ? 'second' : 'seconds'} ago`,
    gone: (kind: 'bus' | 'lightrail', route: string, othersLive: boolean) => `${kind === 'bus' ? 'Bus' : 'Light rail'} ${route}${othersLive ? ' · not reporting' : ''}`,
    moving: (mph: number) => `Moving · about ${mph} mph`, stopped: 'Stopped', unmeasured: 'Speed not measured yet', stop: 'Stop following',
    failed: "The map can't load right now (no connection yet, or this device can't draw it).",
    locale: {},
  },
  es: {
    open: 'Mapa en vivo: todos los autobuses', title: 'Mapa en vivo', zoom: 'Zona del mapa', bergen: 'Bergen', north: 'Norte de NJ', nj: 'Todo NJ',
    loading: 'Buscando vehículos en vivo…', none: 'Ahora mismo no hay vehículos en vivo.',
    counts: (buses: number, rail: number, source: string, time: string) =>
      `${buses.toLocaleString('es-US')} ${buses === 1 ? 'autobús' : 'autobuses'} y ${rail.toLocaleString('es-US')} ${rail === 1 ? 'vagón' : 'vagones'} de tren ligero en vivo · ${source} · más reciente\u00a0${time}`,
    estimate: 'Los puntos se siguen moviendo entre reportes; ese movimiento es una estimación.',
    picked: (kind: 'bus' | 'lightrail', route: string, seconds: number, source: string) =>
      `${kind === 'bus' ? 'Autobús' : 'Tren ligero'} ${route} · actualización de ${source} hace ${seconds} ${seconds === 1 ? 'segundo' : 'segundos'}`,
    gone: (kind: 'bus' | 'lightrail', route: string, othersLive: boolean) => `${kind === 'bus' ? 'Autobús' : 'Tren ligero'} ${route}${othersLive ? ' · sin reportar' : ''}`,
    moving: (mph: number) => `En movimiento · unas ${mph} mph`, stopped: 'Detenido', unmeasured: 'Velocidad aún sin medir', stop: 'Dejar de seguir',
    failed: 'El mapa no puede cargarse ahora (sin conexión o este dispositivo no puede dibujarlo).',
    locale: {
      'Map.Title': 'Mapa',
      'AttributionControl.ToggleAttribution': 'Mostrar u ocultar créditos',
      'NavigationControl.ZoomIn': 'Acercar',
      'NavigationControl.ZoomOut': 'Alejar',
    },
  },
};
