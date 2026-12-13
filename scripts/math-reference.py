# Independent references for Dale's math: WGS84 geodesic (geographiclib 2.1, Karney) and IANA tz (Python zoneinfo, system tzdata).
# Regenerate: python3 -m venv /tmp/v && /tmp/v/bin/pip install geographiclib==2.1 && /tmp/v/bin/python -I scripts/math-reference.py tests/fixtures/math-reference.json
import json, sys, datetime as dt
from zoneinfo import ZoneInfo
from geographiclib.geodesic import Geodesic
NY = ZoneInfo('America/New_York'); UTC = dt.timezone.utc
places = {  # public landmarks, rounded coordinates
 'PABT': (40.7570, -73.9903), 'GWB station': (40.8491, -73.9389), 'Hackensack terminal': (40.8826, -74.0446),
 'Paterson terminal': (40.9168, -74.1718), 'Newark Penn': (40.7347, -74.1644), 'Lincoln Tunnel NJ': (40.7672, -74.0216),
 'Montclair': (40.8259, -74.2090), 'Jersey City': (40.7282, -74.0776)}
pairs = []
names = list(places)
for i in range(len(names)):
  for j in range(i+1, len(names)):
    a, b = places[names[i]], places[names[j]]
    pairs.append({'a': names[i], 'b': names[j], 'lat1': a[0], 'lon1': a[1], 'lat2': b[0], 'lon2': b[1], 'm': round(Geodesic.WGS84.Inverse(*a, *b)['s12'], 3)})
for d in (10, 50, 200, 1000):  # short hops north and east of PABT (stop-proximity scale)
  for az in (0, 90, 45):
    r = Geodesic.WGS84.Direct(40.7570, -73.9903, az, d)
    pairs.append({'a': 'PABT', 'b': f'{d} m at {az} deg', 'lat1': 40.7570, 'lon1': -73.9903, 'lat2': r['lat2'], 'lon2': r['lon2'], 'm': float(d)})
def ms(t): return round(t.timestamp() * 1000)
gtfs, wall = [], []
for date in ('20261101', '20270314', '20261213', '20261231', '20270101'):
  y, m, d = int(date[:4]), int(date[4:6]), int(date[6:])
  noon = dt.datetime(y, m, d, 12, tzinfo=NY)
  for s in range(0, 30 * 3600 + 1, 900):
    gtfs.append({'date': date, 'seconds': s, 'ms': ms(noon) - 12 * 3600_000 + s * 1000})
    day = dt.date(y, m, d) + dt.timedelta(days=s // 86400); rest = s % 86400
    local = dt.datetime(day.year, day.month, day.day, rest // 3600, (rest % 3600) // 60, tzinfo=NY)  # fold=0: first of a repeat; a skipped time uses the earlier offset
    wall.append({'date': date, 'seconds': s, 'ms': ms(local)})
instants = []
for start in (dt.datetime(2026, 11, 1, 4, tzinfo=UTC), dt.datetime(2027, 3, 14, 5, tzinfo=UTC), dt.datetime(2026, 12, 31, 23, tzinfo=UTC)):
  for k in range(0, 4 * 8):
    t = start + dt.timedelta(minutes=15 * k); loc = t.astimezone(NY)
    instants.append({'ms': ms(t), 'ymd': loc.strftime('%Y%m%d'), 'hour': loc.hour, 'offset': int(loc.utcoffset().total_seconds() // 60)})
import os, zoneinfo
zdir = next((d for d in zoneinfo.TZPATH if os.path.isfile(os.path.join(d, 'America', 'New_York'))), None)
if zdir:  # zoneinfo reads system files first; credit those, never the tzdata package
  try:
    tzv = open(os.path.join(zdir, '+VERSION')).read().strip() or 'unknown (system zone files)'
  except (OSError, ValueError):  # missing (Debian tzdata ships none) or unreadable +VERSION
    tzv = 'unknown (system zone files)'
else:  # no system files: zoneinfo falls back to the tzdata package
  try:
    from importlib import metadata; tzv = metadata.version('tzdata')
  except Exception:
    tzv = 'unknown'
json.dump({'source': f'geographiclib {__import__("geographiclib").__version__} WGS84 inverse/direct; Python {sys.version.split()[0]} zoneinfo, IANA tzdata {tzv}', 'pairs': pairs, 'gtfs': gtfs, 'wall': wall, 'instants': instants}, open(sys.argv[1], 'w'), separators=(',', ':'))
