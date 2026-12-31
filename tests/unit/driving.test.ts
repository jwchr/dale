import { describe, expect, it } from 'vitest';
import type { DriveDirection } from '../../src/domain/crossingForecast';
import { drivingNow } from '../../src/domain/driving';
import type { LatestItem, LatestResponse } from '../../src/domain/latestReadings';

const now = Date.parse('2026-12-27T17:40:00-05:00'), minute = 17 * 60 + 40;
const row = (crossingDisplayName: string, travelDirection: string, routeTravelTime: number, more: LatestItem = {}): LatestItem =>
  ({ crossingDisplayName, travelDirection, routeTravelTime, routeTravelTimeHist: 20, routeSpeed: 40, timeStamp: '5:39 PM', isDataAvailable: true, isCrossingClosed: false, ...more });
const bridge = (level: string, way: string, min: number, more: LatestItem = {}) => row('George Washington Bridge', way, min, { facilityModifier: level, ...more });
const report = (title: string, description: string, pubDate = '2026-12-27T17:14:00-05:00'): LatestItem => ({ title, description, pubDate });
function read({ times = [], incidents = [], congestion = [], construction = [], alerts = [] }: Record<string, LatestItem[]>, direction: DriveDirection = 'ToNY', age = 60_000, alertsAge = age) {
  const source = (name: string, items: LatestItem[]) => ({ name, group: 'crossings' as const, agency: 'x', receivedAt: now - age, items });
  const data: LatestResponse = { v: 1, at: now, sources: [source('crossingTimes', times), source('activeIncidents', incidents), source('activeCongestion', congestion), source('activeConstruction', construction), { ...source('crossingAlerts', alerts), receivedAt: now - alertsAge }] };
  return drivingNow(data, direction, now, minute);
}

describe('the bridge and tunnels', () => {
  const times = [bridge('Upper', 'ToNY', 50, { routeSpeed: 6 }), bridge('Lower', 'ToNY', 33, { routeSpeed: 20 }), bridge('Upper', 'ToNJ', 12), bridge('Lower', 'ToNJ', 11), row('Lincoln Tunnel', 'ToNY', 43)];
  it('gives each level its own minutes, usual minutes and pace, for the way the car is going', () => {
    const ny = read({ times });
    expect(ny.upper).toEqual({ id: 'upper', closed: false, minutes: 50, usual: 20, mph: 6, pace: 'jammed', at: '5:39 PM' });
    expect(ny.lower).toMatchObject({ minutes: 33, pace: 'slow' });
    expect(ny.lincoln.minutes).toBe(43);
    expect(read({ times }, 'ToNJ').upper).toMatchObject({ minutes: 12, pace: 'moving' });
  });
  it('calls a level faster only when it is at least 2 minutes faster', () => {
    expect(read({ times }).faster).toBe('lower');
    expect(read({ times }, 'ToNJ').faster).toBeUndefined();
    expect(read({ times: [times[1]!] }).faster).toBeUndefined();
  });
  it('shows no minutes for an old, missing or closed crossing', () => {
    expect(read({ times }, 'ToNY', 16 * 60_000).upper).toEqual({ id: 'upper', closed: false });
    expect(read({ times }).holland).toEqual({ id: 'holland', closed: false });
    const closed = read({ times: [bridge('Upper', 'ToNY', 9, { isCrossingClosed: true }), times[1]!] });
    expect(closed.upper).toEqual({ id: 'upper', closed: true, at: '5:39 PM' });
    expect(closed.faster).toBeUndefined();
  });
});

describe('reports on the way', () => {
  const i95 = report('New Jersey Turnpike/I-95 northbound : Delays', 'NJ Turnpike Auth.: Delays on New Jersey Turnpike/I-95 local lanes northbound North of Exit 69 - I-80 (Teaneck Twp) to George Washington Bridge Lower Level (Fort Lee) all lanes open to traffic 3 mile delay due to volume');
  const i80 = report('I-80 eastbound : Crash', 'NJ DOT - STMC: Crash on I-80 eastbound at Exit 62 - Garden State Parkway (Saddle Brook Twp) right lane closed');
  const hudson = report('Henry Hudson Parkway southbound : Crash', 'Crash on Henry Hudson Parkway southbound at W 125th St');
  it('come in the order the car meets them, and turn around for the drive home', () => {
    expect(read({ incidents: [hudson, i80], congestion: [i95] }).reports.map(({ road }) => road)).toEqual(['I-80', 'I-95', 'Henry Hudson']);
    expect(read({ incidents: [hudson, i80], congestion: [i95] }, 'ToNJ').reports).toEqual([]);
    const home = [report('I-80 westbound : Crash', 'Crash on I-80 westbound at Exit 62'), report('FDR Drive northbound : Crash', 'Crash on FDR Drive northbound at E 96th St')];
    expect(read({ incidents: home }, 'ToNJ').reports.map(({ road }) => road)).toEqual(['FDR', 'I-80']);
  });
  it('keeps a backup\'s length, lanes and place, and leaves any other wording whole', () => {
    expect(read({ congestion: [i95] }).reports[0]).toMatchObject({ miles: '3', lanes: 'local', text: 'North of Exit 69 - I-80 (Teaneck Twp) to George Washington Bridge Lower Level (Fort Lee)' });
    expect(read({ congestion: [{ ...i95, description: String(i95.description).replace('3 mile', '2 1/2 mile') }] }).reports[0]!.miles).toBe('2 1/2');
    expect(read({ incidents: [i80] }).reports[0]!.text).toBe('Crash on I-80 eastbound at Exit 62 - Garden State Parkway (Saddle Brook Twp) right lane closed');
    const partly = report('I-80 eastbound : Delays', 'Delays on I-80 eastbound from Exit 60 to Exit 64 right lane closed');
    expect(read({ congestion: [partly] }).reports[0]!.text).toBe(partly.description);
  });
  it('leaves out other places, trucks, old posts and delays the live minutes already show', () => {
    const out = [
      report('I-80 eastbound : Crash', 'Crash on I-80 eastbound at Exit 34 (Wharton)'),
      report('New Jersey Turnpike/I-95 northbound : Crash', 'Crash on I-95 northbound (Edison Twp)'),
      report('I-95 northbound : Crash', 'ConnDOT: Crash on I-95 northbound (Leonia)'),
      report('George Washington Bridge eastbound : Truck restrictions', 'No trucks over 80 tons'),
      { ...i80, pubDate: '2026-12-26T17:00:00-05:00' },
    ];
    expect(read({ incidents: out }).reports).toEqual([]);
  });
  it('keeps older work that is still in the way, but not a closed ramp in town', () => {
    const work = (words: string) => report('George Washington Bridge eastbound : Construction', words, '2026-12-04T08:42:58-05:00');
    const lane = work('Construction on George Washington Bridge Upper Level eastbound 1 lane closed until further notice.');
    const ramp = work('Construction on George Washington Bridge Upper Level eastbound ramp from Center Avenue (Fort Lee) All lanes closed');
    expect(read({ construction: [lane, ramp] }).reports.map(({ text }) => text)).toEqual([lane.description]);
  });
  it('leaves a posted bridge or tunnel delay to the live minutes, and shows it when there are none', () => {
    const posted = [report('George Washington Bridge eastbound : Delays', 'Delays on George Washington Bridge eastbound'), report('Lincoln Tunnel eastbound : Delays', 'Delays on Lincoln Tunnel eastbound')];
    const times = [bridge('Upper', 'ToNY', 50), bridge('Lower', 'ToNY', 33), row('Lincoln Tunnel', 'ToNY', 43)];
    expect(read({ congestion: posted, times })).toMatchObject({ reports: [], lincolnReports: [] });
    expect(read({ congestion: posted })).toMatchObject({ reports: [{ road: 'GW Bridge' }], lincolnReports: [{ road: 'Lincoln Tunnel' }] });
  });
  it('tells apart two backups on the same stretch', () => {
    const express = { ...i95, description: String(i95.description).replace('local', 'express') };
    const { reports } = read({ congestion: [i95, express] });
    expect(reports.map(({ text }) => text)).toEqual([reports[0]!.text, reports[0]!.text]);
    expect(new Set(reports.map(({ id }) => id)).size).toBe(2);
  });
  it('keeps Lincoln Tunnel roads apart, says a report once, and says when reports are not coming in', () => {
    const helix = report('NJ 495 eastbound : Delays', 'Delays on NJ 495 Eastbound from New Jersey Turnpike (Secaucus) to Lincoln Tunnel (Weehawken Twp), All lanes open');
    const both = read({ incidents: [helix], congestion: [helix] });
    expect(both.reports).toEqual([]);
    expect(both.lincolnReports).toMatchObject([{ road: 'Route 495', kind: 'Delays', text: 'New Jersey Turnpike (Secaucus) to Lincoln Tunnel (Weehawken Twp)' }]);
    expect(both.reportsUnavailable).toBe(false);
    expect(read({ incidents: [i80] }, 'ToNY', 16 * 60_000)).toMatchObject({ reports: [], reportsUnavailable: true });
  });
  it('never counts silence as good news when only Port Authority\'s messages stop coming in', () => {
    const lanes: LatestItem = { SentMessage: 'GWB upper level to NY: 2 lanes closed.', SentDate: '12/27/2026', SentTime: '20:30:00', state: 'Open' };
    expect(read({ alerts: [lanes] }, 'ToNY', 60_000, 2 * 3_600_000)).toMatchObject({ reports: [], reportsUnavailable: true });
    expect(read({ incidents: [i80] }, 'ToNY', 60_000, 2 * 3_600_000)).toMatchObject({ reports: [{ road: 'I-80' }], reportsUnavailable: true });
    expect(read({ alerts: [lanes] })).toMatchObject({ reports: [{ source: 'Port Authority' }], reportsUnavailable: false });
  });
  it('adds the Port Authority\'s own open bridge messages, but not "heavy traffic" ones', () => {
    const alert = (SentMessage: string, more: LatestItem = {}): LatestItem => ({ SentMessage, SentDate: '12/27/2026', SentTime: '22:03:46', state: 'Open', ...more });
    const crash = alert('GWB upper level to NY: 1 lane blocked due to an accident. Updates are posted when situations change.');
    const tidyCrash = String(crash.SentMessage), both = alert('GWB upper level to NY: 2 lanes closed, heavy traffic on the approach.');
    expect(read({ alerts: [both] }).reports.map(({ text }) => text)).toEqual([both.SentMessage]);
    expect(read({ alerts: [crash, alert('GWB to NY: 40 minute delays due to heavy traffic volume'), alert('GWB to NJ: 1 lane blocked'), { ...crash, state: 'Closed' }, { ...crash, SentTime: '18:00:00' }] }).reports)
      .toEqual([{ id: tidyCrash, source: 'Port Authority', road: 'GW Bridge', kind: '', text: 'GWB upper level to NY: 1 lane blocked due to an accident.', posted: Date.parse('2026-12-27T17:03:46-05:00') }]);
  });
  // Port Authority's own words and times, Dec 29 to 31, 2026: one message about 10 PM, and crossing times that only stop.
  it('keeps a level closed all night on one evening message, and never on a plan to close it', () => {
    const lower: LatestItem = { SentMessage: 'The GWB Lower to NY is closed until 5am for roadwork. Use the Upper level.', SentDate: '12/27/2026', SentTime: '12:40:00', state: 'Open' };
    const times = [bridge('Upper', 'ToNY', 12), bridge('Lower', 'ToNY', 0, { isDataAvailable: false })];
    expect(read({ times, alerts: [lower] })).toMatchObject({ lower: { closed: true }, upper: { closed: false, minutes: 12 }, faster: undefined, reports: [{ source: 'Port Authority' }] });
    expect(read({ times, alerts: [{ ...lower, SentTime: '10:39:00' }] })).toMatchObject({ lower: { closed: false }, reports: [] });
    for (const more of ([{ state: 'Closed' }, { SentMessage: 'The GWB Lower to NY will be closed from 10pm until 5am for roadwork.' }, { SentMessage: 'The GWB Lower to NJ is closed until 5am.' }] as LatestItem[]))
      expect(read({ times, alerts: [{ ...lower, ...more }] }).lower.closed).toBe(false);
    // Closed to trucks is open to a car, and the bridge's whole name counts too.
    expect(read({ times, alerts: [{ ...lower, SentMessage: 'The GWB Lower to NY is closed to trucks.' }] }).lower.closed).toBe(false);
    for (const some of ['to all trucks', 'for trucks', 'to all vehicles over 10 tons', 'until 5am to commercial traffic', 'to tractor-trailers', 'until 5am for oversized loads', 'to all vehicles weighing over 10 tons', 'to all vehicles weighing more than 10 tons', 'until 5 a.m. for trucks', 'to all traffic except passenger cars'])
      expect(read({ times, alerts: [{ ...lower, SentMessage: `The GWB Lower to NY is closed ${some}. Use the Upper level.` }] }).lower.closed).toBe(false);
    expect(read({ times, alerts: [{ ...lower, SentMessage: 'The GWB Lower to NY is closed. Trucks use the Upper level.' }] }).lower.closed).toBe(true);
    // A truck that caused it, or work "over the weekend", closes it to cars too.
    for (const all of ['due to a disabled truck', 'due to an overturned tractor trailer', 'due to trucks blocking it', 'for removal of a commercial vehicle', 'for roadwork over the weekend', 'to traffic', 'to all vehicles'])
      expect(read({ times, alerts: [{ ...lower, SentMessage: `The GWB Lower to NY is closed ${all}. Use the Upper level.` }] }).lower.closed, all).toBe(true);
    for (const SentMessage of ['The George Washington Bridge Lower Level to New York is closed to all traffic.', 'GWB Lower Level to NY is closed due to an accident.'])
      expect(read({ times, alerts: [{ ...lower, SentMessage }] }).lower).toMatchObject({ closed: true, until: undefined });
    // A message left up for hours loses to cars that are timed across; one from the last hour does not.
    const timed = [bridge('Upper', 'ToNY', 12), bridge('Lower', 'ToNY', 14)];
    expect(read({ times: timed, alerts: [lower] }).lower).toMatchObject({ closed: false, minutes: 14 });
    expect(read({ times: timed, alerts: [{ ...lower, SentTime: '22:20:00' }] }).lower.closed).toBe(true);
    expect(read({ times, alerts: [{ ...lower, SentTime: '22:20:00', SentMessage: 'The GWB to NY is closed.' }] })).toMatchObject({ lower: { closed: true }, upper: { closed: true } });
  });
  it('reads every closure in one message, each with its own way over', () => {
    const times = [bridge('Upper', 'ToNY', 0, { isDataAvailable: false }), bridge('Lower', 'ToNY', 0, { isDataAvailable: false })];
    const closed = (SentMessage: string) => { const { upper, lower } = read({ times, alerts: [{ SentMessage, SentDate: '12/27/2026', SentTime: '22:20:00', state: 'Open' }] }); return [upper.closed, lower.closed]; };
    expect(closed('The GWB Upper to NJ is closed until 5am. The GWB Lower to NY is closed until 5am.')).toEqual([false, true]);
    expect(closed('The GWB Upper to NY is closed and the Lower to NY is closed.')).toEqual([true, true]);
    expect(closed('The GWB Upper to NY is open. The Lower to NJ is closed.')).toEqual([false, false]);
    for (const some of ['for trucks', 'to trucks', 'to buses'])
      expect(closed(`The GWB Lower to NY is closed and the Upper to NY is closed ${some}.`), some).toEqual([false, true]);
    expect(closed('The GWB Upper and Lower Levels to NY are closed.')).toEqual([true, true]);
  });
  it('knows when a closed level opens again, across midnight, and never guesses at a day', () => {
    const until = (words: string, SentTime = '22:20:00') => read({ times: [], alerts: [{ SentMessage: `The GWB Lower to NY is closed ${words}.`, SentDate: '12/27/2026', SentTime, state: 'Open' }] }).lower.until;
    expect(until('until 5am for roadwork')).toBe(Date.parse('2026-12-28T05:00:00-05:00'));
    expect(until('until 5 a.m')).toBe(Date.parse('2026-12-28T05:00:00-05:00'));
    expect(until('until 11:30 PM')).toBe(Date.parse('2026-12-27T23:30:00-05:00'));
    // Left up past its own time, it says nothing about when.
    expect(until('until 5pm', '18:20:00')).toBeUndefined();
    expect(until('until 12am')).toBe(Date.parse('2026-12-28T00:00:00-05:00'));
    for (const words of ['until 5am Monday', 'until 5am on 12/30', 'until 5 p.m. tomorrow', 'until 5am, Wednesday', 'until 5am the next day', 'until further notice', 'for roadwork', 'until 25am']) expect(until(words)).toBeUndefined();
  });
  it('says nothing is known about closures with no messages and no minutes', () => {
    const none = [bridge('Upper', 'ToNY', 12), bridge('Lower', 'ToNY', 0, { isDataAvailable: false })], old = 2 * 3_600_000;
    expect(read({ times: none }).closuresKnown).toBe(true);
    expect(read({ times: none }, 'ToNY', 60_000, old).closuresKnown).toBe(false);
    // A list cut short can have lost the closure.
    expect(read({ times: none, alerts: Array<LatestItem>(100).fill({}) }).closuresKnown).toBe(false);
    expect(read({ times: [bridge('Upper', 'ToNY', 12), bridge('Lower', 'ToNY', 14)] }, 'ToNY', 60_000, old).closuresKnown).toBe(true);
  });
  it('knows where 511NJ puts a report, and only from a whole place', () => {
    const spots = ['40.85123 -73.95123', '', '40.85123', 'north -73.9'].map(point => read({ incidents: [{ ...i80, point }] }).reports[0]!.spot);
    expect(spots).toEqual([[40.85123, -73.95123], undefined, undefined, undefined]);
  });
});
