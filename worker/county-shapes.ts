type Point = [lon: number, lat: number];
export type CountyShapes = { name: string; rings: Point[][] }[];

export function compileCountyShapes(shapes: CountyShapes) {
  const counties = shapes.map(({ name, rings }) => ({
    name: name.toLowerCase().trim(),
    rings: rings.filter(ring => ring.length >= 3).map(points => {
      let west = Infinity, east = -Infinity, south = Infinity, north = -Infinity;
      for (const [x, y] of points) {
        west = Math.min(west, x); east = Math.max(east, x);
        south = Math.min(south, y); north = Math.max(north, y);
      }
      return { points, west, east, south, north };
    }),
  }));
  return (lon: number, lat: number) => counties.find(county => {
    let inside = false;
    for (const { points, west, east, south, north } of county.rings) {
      if (lon < west || lon > east || lat < south || lat > north) continue;
      // Even-odd fill handles holes and detached pieces, independent of ring orientation.
      for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
        const [x, y] = points[i]!, [px, py] = points[j]!;
        if ((y > lat) !== (py > lat) && lon < x + (px - x) * (lat - y) / (py - y)) inside = !inside;
      }
    }
    return inside;
  })?.name;
}
