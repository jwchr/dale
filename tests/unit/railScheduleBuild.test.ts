import { describe, expect, it } from 'vitest';
// @ts-expect-error The Node build script is plain JavaScript.
import { buildRailSchedule, changedRailDates, encodeRailSchedule, readRailZip } from '../../scripts/build-rail-schedule.mjs';
import { zipSync, strToU8 } from 'fflate';

const monday = '20261228';
const tuesday = '20261229';
const trip = 'a,branch,w,1612,Spring Valley';
const call = 'a,1,penn,08:00:00,08:01:00,0,0';
const destination = 'a,3,home,08:40:00,08:40:00,0,0';

function feed() {
  return {
    'routes.txt': 'route_id,route_type,route_short_name\nbranch,2,PASC\nmain,2,MNBN\nport-jervis,2,MNBNP\ncity,2,NEC\nlight,0,HBLR\n',
    'stops.txt': [
      'stop_id,stop_name,stop_lat,stop_lon',
      'penn,NEW YORK PENN STATION,40.7505,-73.9935',
      'upper,SECAUCUS UPPER LEVEL,40.761,-74.075',
      'lower,SECAUCUS LOWER LEVEL,40.762,-74.075',
      'hob,HOBOKEN,40.7359,-74.0278',
      'home,HOHOKUS,41.001,-74.115',
      'glen,GLEN ROCK BORO HALL,40.963,-74.129',
      'other,OTHER STATION,40.5,-74.5',
    ].join('\n'),
    'trips.txt': [
      'trip_id,route_id,service_id,block_id,trip_headsign',
      trip, 'b,main,w,2201,HOBOKEN', 'c,port-jervis,w,51,HOBOKEN',
      'd,city,w,3809,OTHER STATION', 'e,light,light-only,L1,HOBOKEN', 'f,city,w,42,OTHER STATION',
    ].join('\n'),
    'stop_times.txt': [
      'trip_id,stop_sequence,stop_id,arrival_time,departure_time,pickup_type,drop_off_type',
      destination, call, 'a,2,lower,08:15:00,08:16:00,0,1',
      'b,1,glen,25:10:00,25:10:00,1,0', 'b,2,hob,25:50:00,25:50:00,0,0',
      'c,1,home,09:00:00,09:00:00,0,0', 'c,2,hob,09:20:00,09:20:00,0,0',
      'd,1,penn,08:40:00,08:40:00,0,0', 'd,2,upper,08:50:00,08:50:00,0,0', 'd,3,other,09:00:00,09:00:00,0,0',
      'e,1,penn,08:40:00,08:40:00,0,0', 'e,2,hob,08:50:00,08:50:00,0,0',
      'f,1,penn,08:40:00,08:40:00,0,0', 'f,2,other,09:00:00,09:00:00,0,0',
    ].join('\n'),
    'calendar_dates.txt': `service_id,date,exception_type\nw,${monday},1\nw,${tuesday},1\nlight-only,20261231,1`,
  };
}

type Feed = Partial<ReturnType<typeof feed>> & Record<string, string | undefined>;
function zip(files: ReturnType<typeof feed>) {
  return zipSync(Object.fromEntries(Object.entries(files).map(([name, contents]) => [name, strToU8(contents)])));
}

describe('rail schedule builder', () => {
  it('builds a byte-stable table with joined Secaucus platforms, route codes, sequence order and both flags', () => {
    const files = feed();
    const schedule = buildRailSchedule(readRailZip(zip(files)));
    expect(encodeRailSchedule(schedule)).toBe(encodeRailSchedule(buildRailSchedule(files)));
    expect(schedule).toMatchObject({
      version: 1, source: { name: expect.stringContaining('NJ Transit'), url: 'https://www.njtransit.com/rail_data.zip' },
      feedStart: monday, feedEnd: tuesday, sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      services: [{ id: 'w', dates: [monday, tuesday] }],
    });
    expect(schedule.stations).toContainEqual({ name: 'Secaucus Junction', lat: 40.761, lon: -74.075, stopIds: ['lower', 'upper'] });
    expect(schedule.stations.map((s: { name: string }) => s.name)).toEqual(
      ['Glen Rock Boro Hall', 'Ho-Ho-Kus', 'Hoboken', 'New York Penn Station', 'Secaucus Junction'],
    );
    expect(schedule.trips.map((t: { line: string; trainNumber: string }) => [t.line, t.trainNumber]).sort()).toEqual(
      [['MNBN', '2201'], ['MNBNP', '51'], ['NEC', '3809'], ['PASC', '1612']],
    );
    expect(schedule.trips.find((t: { trainNumber: string }) => t.trainNumber === '1612')).toEqual({
      line: 'PASC', trainNumber: '1612', headsign: 'Spring Valley', service: 0, calls: [[3, 480, 481, 0], [4, 495, 496, 2], [1, 520, 520, 0]],
    });
    expect(schedule.trips.find((t: { trainNumber: string }) => t.trainNumber === '2201').calls[0]).toEqual([0, 1510, 1510, 1]);
    expect(schedule.trips.find((t: { trainNumber: string }) => t.trainNumber === '3809').calls.at(-1)[0]).toBe(4);
  });

  it('covers only days on which a listed train runs', () => {
    const files = feed();
    files['trips.txt'] += '\ng,main,extra,71,Hoboken\nh,city,far-only,43,OTHER STATION';
    files['stop_times.txt'] += '\ng,1,glen,05:00:00,05:00:00,0,0\ng,2,hob,05:20:00,05:20:00,0,0\nh,1,penn,05:00:00,05:00:00,0,0\nh,2,other,05:20:00,05:20:00,0,0';
    files['calendar_dates.txt'] += `\nextra,${tuesday},1\nextra,20270102,1\nextra,20270102,2\nextra,20261226,1\nextra,20261226,2\nfar-only,20270103,1`;
    expect(buildRailSchedule(files)).toMatchObject({ feedStart: monday, feedEnd: tuesday });
  });

  it('honors a type 2 exception regardless of row order and compares only the next seven service dates', () => {
    const files = feed();
    files['trips.txt'] += '\ng,main,extra,71,Hoboken';
    files['stop_times.txt'] += '\ng,1,glen,05:00:00,05:00:00,0,0\ng,2,hob,05:20:00,05:20:00,0,0';
    files['calendar_dates.txt'] += `\nextra,${monday},1\nextra,${tuesday},1`;
    const old = buildRailSchedule(files);
    files['calendar_dates.txt'] = files['calendar_dates.txt'].replace(/\n/, `\nextra,${tuesday},2\n`);
    const next = buildRailSchedule(files);
    expect(next.services).toContainEqual({ id: 'extra', dates: [monday] });
    expect(next.sha256).not.toBe(old.sha256);
    expect(changedRailDates(old, next, '20261223')).toEqual([tuesday]);
    expect(changedRailDates(old, next, '20261222')).toEqual([]);
    expect(changedRailDates(old, next, monday)).toEqual([tuesday]);
    expect(changedRailDates(old, old, monday)).toEqual([]);
  });

  it.each<[string, (files: Feed) => void, RegExp]>([
    ['missing file', files => { delete files['trips.txt']; }, /missing trips.txt/],
    ['missing column', files => { files['trips.txt'] = 'trip_id,route_id,service_id,train,trip_headsign'; }, /trips.txt.*block_id/],
    ['missing line', files => { files['routes.txt'] = files['routes.txt']?.replace('2,PASC', '0,PASC'); }, /PASC/],
    ['missing station', files => { files['stops.txt'] = files['stops.txt']?.replace('SECAUCUS LOWER LEVEL', 'NEWARK'); }, /SECAUCUS LOWER LEVEL/],
    ['backward times', files => { files['stop_times.txt'] = files['stop_times.txt']?.replace(destination, destination.replaceAll('08:40', '08:10')); },
      /times go backward/],
    ['empty service', files => { files['trips.txt'] = files['trips.txt']?.replace(trip, trip.replace(',w,', ',missing,')); }, /service.*no dates/i],
    ['empty weekday', files => { files['calendar_dates.txt'] = files['calendar_dates.txt']?.replace(tuesday, '20261230'); }, /20261229.*no trains/],
    ['too large', files => { files['trips.txt'] = files['trips.txt']?.replace('Spring Valley', 'x'.repeat(400_000)); }, /400 KB/],
    ['unknown exception', files => { files['calendar_dates.txt'] += `\nw,${tuesday},3`; }, /exception type/],
    ['calendar.txt', files => { files['calendar.txt'] = 'service_id'; }, /calendar.txt/],
    ['fractional minute', files => { files['stop_times.txt'] = files['stop_times.txt']?.replace('08:15:00', '08:15:01'); }, /whole minutes/],
    ['unsupported pickup', files => { files['stop_times.txt'] = files['stop_times.txt']?.replace(call, call.replace(/,0,0$/, ',2,0')); }, /pickup_type/],
  ])('refuses %s', (_, modify, error) => {
    const files = feed();
    modify(files);
    expect(() => buildRailSchedule(files)).toThrow(error);
  });
});
