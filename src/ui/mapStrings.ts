/** `second` of the buses were placed by NJ Transit's second feed (BUSDV2), which gives no time of its own. */
export const mapStrings = {
  en: { othersSource: (main: string, second: number, all: number) => {
      const agency = main.replace(/ GTFS-RT G2$/, ''), timed = `timed when Dale received ${second === 1 ? 'it' : 'them'}`;
      return !second ? agency : second === all ? `${agency}, ${timed}` : `${agency} · ${second} ${timed}`;
    }, others: (n: number, source: string, time: string) => `${n === 1 ? '1 other bus' : `${n} other buses`} live · ${source} · newest ${time}. Movement between reports is an estimate.`, retry: 'Try the map again', views: 'Map view', street: 'Street map', transit: 'Transit map', line: 'Line diagram', close: 'Zoom to bus', route: 'Whole route', marker: 'Bus marker · approximate diagram position', lastMarker: 'Last reported spot · GPS stopped, not where the bus is now', schematic: 'Schematic · spacing is not distance. Major roads and towns are in Transit map.', unplaced: 'The marker cannot be placed reliably on this diagram. Use the street or transit map.', here: 'Reported here', next: 'Boarding / next stop', yours: 'Your destination', listed: (n: number) => `All ${n} listed stops`, between: (n: number) => n === 1 ? '1 other listed stop' : `${n} other listed stops`,
  },
  es: { othersSource: (main: string, second: number, all: number) => {
      const agency = main.replace(/ GTFS-RT G2$/, ''), timed = `con la hora en que Dale ${second === 1 ? 'la recibió' : 'las recibió'}`;
      return !second ? agency : second === all ? `${agency}, ${timed}` : `${agency} · ${second} ${timed}`;
    }, others: (n: number, source: string, time: string) => `${n === 1 ? '1 autobús más' : `${n} autobuses más`} en vivo · ${source} · más reciente ${time}. El movimiento entre reportes es una estimación.`, retry: 'Intentar el mapa otra vez', views: 'Vista del mapa', street: 'Calles', transit: 'Mapa de transporte', line: 'Diagrama de línea', close: 'Acercar al autobús', route: 'Toda la ruta', marker: 'Autobús · posición aproximada en el diagrama', lastMarker: 'Último punto reportado · sin GPS, no es dónde está el autobús ahora', schematic: 'Esquema · la separación no representa distancia. Consulta calles principales y ciudades en Mapa de transporte.', unplaced: 'No se puede colocar el marcador con confianza en este diagrama. Usa el mapa de calles o transporte.', here: 'Posición reportada aquí', next: 'Subida / próxima parada', yours: 'Tu destino', listed: (n: number) => `Las ${n} paradas indicadas`, between: (n: number) => n === 1 ? '1 otra parada indicada' : `${n} otras paradas indicadas`,
  },
};
export type MapStrings = typeof mapStrings.en;
