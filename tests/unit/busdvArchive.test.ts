import { describe, expect, it, vi } from 'vitest';
import { BOARDS_AGAIN_MAX, boardLocations, BusDvArchive, BUSDV_FEEDS, BUSDV_REQUEST_LIMIT, STATEWIDE_RADIUS, VEHICLE_AREAS, VEHICLE_MODES,
  TRIP_STOPS_PER_HOUR, busDvCoverage, busDvCoverageStatus, busDvLocationCodes, busDvTripRefs, newBusDvState,
  pabtGateRows, PABT_BYTES_MAX, PABT_GATE_MS, PABT_ROWS_MAX, type BusDvPlan, type PabtBoard, type BusDvState } from '../../worker/busdv-archive';
import { BOARD_COVERS_MS } from '../../worker/gate-collector';
import { HISTORY_INTERVAL_MS, nextPollAt } from '../../worker/history-journal';

// Acceptance evidence: the day simulations check every mode, board gap (including the start/end
// boundaries), daily mode labels, rolling reservations and renewal across private JSON checkpoints.
// Other tests exercise exact byte reconstruction, safe partial output, cooldown/retry/ceiling paths,
// stream limits, hostile responses and stale plans. No UI or calibrated spatial claim is produced.
const NOW = Date.UTC(2026, 10, 26, 17), HOUR = 3_600_000, DAY = 24 * HOUR;
const TOKEN = 'synthetic-busdv-token', USER = 'synthetic-api-user', PASSWORD = 'synthetic-api-password';
const locations = (count: number) => Array.from({ length: count }, (_, n) => `S${String(n).padStart(3, '0')}`);
const encode = (text: string) => new TextEncoder().encode(text);
interface Call { method: string; fields: Record<string, string>; at: number }
type Answer = (call: Call) => Response | Promise<Response>;

function harness(count = 300, timeoutMs = 20_000) {
  let now = NOW, state = newBusDvState(), checkpoint: BusDvState, pabt: PabtBoard | undefined;
  const calls: Call[] = [], answers: Record<string, Answer> = {};
  const credentials = { NJT_API_USERNAME: USER, NJT_API_PASSWORD: PASSWORD };
  const fetchImpl = (async (url: RequestInfo | URL, init?: RequestInit) => {
    if (!String(url).startsWith('https://pcsdata.njtransit.com/api/BUSDV2/')) throw new Error('unexpected host');
    if (init?.redirect !== 'manual' || init?.method !== 'POST' || !(init.body instanceof FormData)) throw new Error('unsafe request');
    const call: Call = { method: String(url).split('/').at(-1)!, fields: Object.fromEntries(init.body.entries()) as Record<string, string>, at: now };
    calls.push(call);
    if (answers[call.method]) return answers[call.method]!(call);
    if (call.method === 'authenticateUser') return Response.json({ Authenticated: 'True', UserToken: TOKEN });
    if (call.fields.token !== TOKEN) throw new Error('wrong token');
    if (call.method === 'getLocations') return Response.json(locations(count).map(code => ({ bus_terminal_code: code })));
    return Response.json({ synthetic: call.method });
  }) as typeof fetch;
  const archive = () => new BusDvArchive(state, credentials, fetchImpl, () => now, timeoutMs);
  return { calls, answers, credentials, fetchImpl, archive, get state() { return state; }, get pabt() { return pabt; },
    time: (at: number) => { now = at; },
    /** accept: whether the raw archive takes this poll's answers (service.ts calls onAccepted from capture). */
    async run(accept = true) {
      const a = archive(), plan = a.prepare(now);
      checkpoint = JSON.parse(JSON.stringify(state)) as BusDvState;
      if (!plan || typeof plan === 'string') return plan;
      // A cold collector with the pre-I/O checkpoint must still honor the same reservation.
      state = checkpoint;
      const collector = archive(), result = await collector.collect(plan);
      if (collector.pabtBoard) pabt = collector.pabtBoard;
      if (accept) for (const response of result.responses) response.onAccepted?.();
      return result;
    } };
}
type Result = Awaited<ReturnType<BusDvArchive['collect']>>;
function result(value: Result | string | undefined): Result {
  if (!value || typeof value === 'string') throw new Error(`poll refused: ${value}`);
  return value;
}
interface Entry { method: string; mode?: string; stop?: string; status: string; text?: string; base64?: string }
function entries(r: Result): Entry[] {
  const poll = r.responses.find(v => String(v.feed) === 'busdv-poll');
  return poll ? JSON.parse(new TextDecoder().decode(poll.bytes)).responses as Entry[] : [];
}

describe('BUSDV2 private raw archive', () => {
  it.each([{ count: 300, gap: 30 * 60_000 }, { count: 100, gap: 15 * 60_000 + 42_000 }])(
    'paces a day of 42 s polls for $count boards within $gap ms, with BUS and one light rail mode in turn every poll (Control Center, Dec 1)', async ({ count, gap }) => {
      const h = harness(count), boardAt = new Map<string, number[]>(), railModes = VEHICLE_MODES.filter(m => m !== 'BUS');
      let polls = 0, dailyResponses = 0;
      for (let offset = 0; offset < DAY; offset += 42_000) {
        const at = NOW + offset; h.time(at);
        const start = h.calls.length, r = result(await h.run());
        expect(r.failures).toEqual([]);
        const current = h.calls.slice(start);
        expect(current.filter(c => c.method === 'getVehicleLocations').map(c => c.fields.mode)).toEqual(['BUS', railModes[polls % railModes.length]]);
        for (const c of current.filter(c => c.method === 'getBusDV')) {
          const times = boardAt.get(c.fields.stop!) ?? [];
          times.push(at); boardAt.set(c.fields.stop!, times);
        }
        expect(entries(r).filter(e => e.method === 'getVehicleLocations' && e.status === 'ok')).toHaveLength(2);
        dailyResponses += r.responses.filter(v => String(v.feed) !== 'busdv-poll').length;
        polls++;
      }
      const select = (method: string) => h.calls.filter(c => c.method === method);
      expect(select('getVehicleLocations')).toHaveLength(polls * 2);
      for (const [n, mode] of railModes.entries()) {
        expect(select('getVehicleLocations').filter(c => c.fields.mode === mode)).toHaveLength(Math.ceil((polls - n) / railModes.length));
      }
      expect(select('authenticateUser')).toHaveLength(2);
      expect(dailyResponses).toBe(8);
      for (const method of ['getLocations', 'getBusRoutes']) for (const mode of VEHICLE_MODES) {
        expect(select(method).filter(c => c.fields.mode === mode)).toHaveLength(1);
      }
      expect(h.calls.length).toBeLessThan(BUSDV_REQUEST_LIMIT);
      expect(Object.values(h.state.budget.hours).reduce((a, b) => a + b, 0)).toBe(h.calls.length);
      expect([...boardAt.keys()].filter(code => code !== 'PABT').sort()).toEqual(locations(count));
      for (const code of locations(count)) {
        const times = [NOW, ...boardAt.get(code)!, NOW + DAY];
        for (let n = 1; n < times.length; n++) expect(times[n]! - times[n - 1]!, `board ${code}`).toBeLessThanOrEqual(gap);
      }
      expect(select('getBusDV')[0]!.fields).toEqual({ token: TOKEN, stop: 'PABT', direction: '', route: '', IP: '', minutesRequested: '', maxVariants: '', sortMode: '' });
      expect(select('getVehicleLocations')[0]!.fields).toEqual({ token: TOKEN, mode: 'BUS', lat: '40.2', lon: '-74.6', radius: STATEWIDE_RADIUS });
      // 100 miles in feet: a radius of 200 returned no vehicles live (Nov 26, 2026), so the unit is likely feet.
      expect(STATEWIDE_RADIUS).toBe('528000');
      // Each light rail call asks only around its own line, so it is not the whole statewide list again.
      for (const mode of railModes) for (const c of select('getVehicleLocations').filter(v => v.fields.mode === mode)) {
        expect(c.fields).toEqual({ token: TOKEN, mode, ...VEHICLE_AREAS[mode] });
        expect(Number(c.fields.radius)).toBeLessThan(Number(STATEWIDE_RADIUS) / 5);
      }
    }, 60_000);

  it('preserves UTF-8 including BOM, whitespace, non-UTF-8 bytes, and exact labeled daily bytes', async () => {
    const h = harness(), text = '\ufeff {"value":"café \\u00e9"}\r\n', odd = new Uint8Array([0x7b, 0xff, 0]);
    const daily = encode(' [ {"bus_terminal_code":"S001"} ] \r\n');
    h.answers.getVehicleLocations = c => new Response(c.fields.mode === 'BUS' ? encode(text) : odd);
    h.answers.getLocations = () => new Response(daily);
    const r = result(await h.run());
    expect(r.secrets).toContain(TOKEN);
    expect(entries(r).find(e => e.mode === 'BUS' && e.method === 'getVehicleLocations')!.text).toBe(text);
    expect(encode(entries(r).find(e => e.mode === 'BUS' && e.method === 'getVehicleLocations')!.text!)).toEqual(encode(text));
    for (const e of entries(r).filter(e => e.method === 'getVehicleLocations' && e.mode !== 'BUS')) {
      expect(new Uint8Array(Buffer.from(e.base64!, 'base64'))).toEqual(odd);
    }
    const lists = r.responses.filter(v => String(v.feed) === 'busdv-getLocations');
    expect(lists.map(v => v.label).sort()).toEqual([...VEHICLE_MODES].sort());
    for (const v of lists) expect(v.bytes).toEqual(daily);
    for (const v of r.responses) for (const secret of [TOKEN, USER, PASSWORD]) expect(new TextDecoder().decode(v.bytes)).not.toContain(secret);
    expect(BUSDV_FEEDS).toEqual(['busdv-poll', 'busdv-getLocations', 'busdv-getBusRoutes']);
  });

  it('records a 503 board in the bundle and failures while retaining siblings', async () => {
    const h = harness(); h.answers.getBusDV = () => new Response('upstream details', { status: 503 });
    const r = result(await h.run());
    expect(r.failures).toContainEqual(expect.objectContaining({ feed: 'busdv-getBusDV', stop: 'PABT', code: 'http-error' }));
    expect(entries(r)).toContainEqual(expect.objectContaining({ method: 'getBusDV', stop: 'PABT', status: 'http-error' }));
    expect(entries(r).filter(e => e.method === 'getVehicleLocations' && e.status === 'ok')).toHaveLength(2); // BUS and one light rail mode
    expect(JSON.stringify(entries(r))).not.toContain('upstream details');
  });

  it('asks a board that gave no answer once more at the next poll, without moving the round of boards', async () => {
    const down = (stop: string, times: number) => {
      let left = times;
      return (c: Call) => c.fields.stop === stop && left-- > 0 ? new Response('', { status: 503 }) : Response.json({ DVTrip: [] });
    };
    /** Every board asked, poll by poll, over 20 polls. */
    const asked = async (answer: Answer) => {
      const h = harness(12); h.answers.getBusDV = answer;
      const polls: string[][] = [];
      for (let n = 0; n < 20; n++) {
        h.time(NOW + n * 42_000); const from = h.calls.length; await h.run();
        polls.push(h.calls.slice(from).filter(c => c.method === 'getBusDV').map(c => c.fields.stop!));
      }
      return polls;
    };
    const usual = await asked(() => Response.json({ DVTrip: [] }));
    const at = usual.findIndex(p => p.some(stop => stop !== 'PABT')), stop = usual[at]!.find(v => v !== 'PABT')!;
    const extra = (polls: string[][]) => polls.map((p, n) => p.length - usual[n]!.length);
    const once = usual.map((_, n) => n === at + 1 ? 1 : 0);
    for (const times of [1, 2]) {
      const polls = await asked(down(stop, times));
      expect(polls[at + 1]).toEqual([...usual[at + 1]!, stop]);
      expect(extra(polls)).toEqual(once); // asked again once, and never a third time in a row
      expect(polls.map((p, n) => n === at + 1 ? p.slice(0, -1) : p)).toEqual(usual); // the round goes on as if nothing happened
    }
  });

  it('asks both again when two boards fail in the same poll, and neither a third time in a row', async () => {
    const run = async (lost: string[], times: number) => {
      const h = harness(60), left = new Map(lost.map(stop => [stop, times])), polls: string[][] = [];
      h.answers.getBusDV = c => {
        const n = left.get(c.fields.stop!) ?? 0; left.set(c.fields.stop!, n - 1);
        return n > 0 ? new Response('', { status: 503 }) : Response.json({ DVTrip: [] });
      };
      for (let n = 0; n < 12; n++) {
        h.time(NOW + n * 42_000); const from = h.calls.length; await h.run();
        polls.push(h.calls.slice(from).filter(c => c.method === 'getBusDV').map(c => c.fields.stop!));
      }
      return polls;
    };
    const usual = await run([], 0), round = (p: string[]) => p.filter(stop => stop !== 'PABT');
    const at = usual.findIndex(p => round(p).length > 1), lost = round(usual[at]!).slice(0, 2);
    expect(lost).toHaveLength(2);
    for (const times of [1, 2]) {
      const polls = await run(lost, times);
      expect([...polls[at + 1]!].sort()).toEqual([...usual[at + 1]!, ...lost].sort());
      expect(polls.filter((_, n) => n !== at + 1)).toEqual(usual.filter((_, n) => n !== at + 1)); // the round goes on as if nothing happened
    }
  });

  it('keeps a board that found no room in the request budget waiting for a later poll', async () => {
    const h = harness(60); await h.run();
    const stops = (from: number) => h.calls.slice(from).filter(c => c.method === 'getBusDV').map(c => c.fields.stop!);
    const waiting = boardLocations(h.state).slice(-2), hour = Math.floor(NOW / HOUR), spent = h.state.budget.hours[hour]!;
    h.state.boardsAgain = [...waiting]; h.state.budget.hours[hour] = BUSDV_REQUEST_LIMIT - 20;
    h.time(NOW + 42_000); let from = h.calls.length; await h.run();
    expect(stops(from).filter(stop => waiting.includes(stop))).toEqual([]);
    expect(h.state.boardsAgain).toEqual(waiting);
    h.state.budget.hours[hour] = spent; h.time(NOW + 84_000); from = h.calls.length; await h.run();
    expect(stops(from)).toEqual(expect.arrayContaining(waiting));
    expect(h.state.boardsAgain).toBeUndefined();
  });

  it('asks at most a few boards again after a long outage, the longest waiting first (Neon on #709)', async () => {
    const h = harness(60); let down = true, slow = 0;
    // Each poll of the outage: every board fails, and later ones are never sent because the first answers took too long.
    h.answers.getBusDV = () => { if (!down) return Response.json({ DVTrip: [] }); h.time(slow + 13_000); return new Response('', { status: 503 }); };
    await h.run(); const first: string[] = [];
    for (let n = 1; n <= 20; n++) {
      slow = NOW + n * 42_000; h.time(slow); await h.run();
      if (first.length < BOARDS_AGAIN_MAX) first.push(...(h.state.boardsAgain ?? []).filter(stop => !first.includes(stop)));
      expect((h.state.boardsAgain ?? []).length).toBeLessThanOrEqual(BOARDS_AGAIN_MAX);
    }
    expect(h.state.boardsAgain).toHaveLength(BOARDS_AGAIN_MAX);
    expect(h.state.boardsAgain).toEqual(first.slice(0, BOARDS_AGAIN_MAX));
    down = false; h.time(NOW + 21 * 42_000); const from = h.calls.length, waiting = [...h.state.boardsAgain!]; await h.run();
    const asked = h.calls.slice(from).filter(c => c.method === 'getBusDV').map(c => c.fields.stop!);
    expect(asked).toEqual(expect.arrayContaining(waiting));
    expect(new Set(asked).size).toBe(asked.length);
    expect(asked.length).toBeLessThanOrEqual(1 + 3 + BOARDS_AGAIN_MAX);
  });

  it('keeps the next ask for the board of the round when Port Authority fails with it, and adds none after a rate limit (Neon on #694)', async () => {
    const ok = () => Response.json({ DVTrip: [] }), h = harness(12);
    /** The boards asked in poll `n`, answered by `answer`. */
    const poll = async (n: number, answer: Answer = ok) => {
      h.answers.getBusDV = answer; h.time(NOW + n * 42_000);
      const from = h.calls.length; await h.run();
      return h.calls.slice(from).filter(c => c.method === 'getBusDV').map(c => c.fields.stop!);
    };
    // Port Authority's answer fails last, so its failure is the later of the two.
    const down: Answer = async c => { if (c.fields.stop === 'PABT') await new Promise(done => setTimeout(done, 5)); return new Response('', { status: 503 }); };
    const twin = harness(12); twin.answers.getBusDV = ok;
    let at = 0, lost: string | undefined;
    for (; at < 20 && !lost; at++) {
      // The same polls on a healthy night say when both are asked at once.
      twin.time(NOW + at * 42_000); const from = twin.calls.length; await twin.run();
      const both = twin.calls.slice(from).filter(c => c.method === 'getBusDV').map(c => c.fields.stop!);
      if (both.includes('PABT')) lost = both.find(stop => stop !== 'PABT');
      expect(await poll(at, lost ? down : ok)).toEqual(both);
    }
    expect(lost).toBeDefined();
    expect(await poll(at++)).toContain(lost);

    for (let limited = false; at < 40 && !limited; at++) {
      await poll(at, c => { if (c.fields.stop === 'PABT') return ok(); limited = true; return new Response('', { status: 429 }); });
    }
    expect(h.state.pauseUntil).toBeGreaterThan(NOW + at * 42_000);
    expect(h.state.boardsAgain).toBeUndefined();
  });

  it('retains failure-only bundles when every data request fails', async () => {
    const h = harness();
    for (const method of ['getVehicleLocations', 'getBusDV', 'getLocations', 'getBusRoutes']) h.answers[method] = () => new Response('', { status: 503 });
    const r = result(await h.run());
    // Two vehicle calls (BUS and one light rail mode), the one extra BUS ask, eight daily lists and the Port Authority board.
    expect(entries(r)).toHaveLength(12);
    expect(r.failures).toHaveLength(12);
    expect(entries(r).every(e => e.status === 'http-error')).toBe(true);
  });

  it('drops an invalid token error body, remints once next poll, and preserves healthy modes', async () => {
    const h = harness();
    h.answers.getVehicleLocations = c => c.fields.mode === 'NLR'
      ? Response.json({ errorMessage: 'Invalid token.' }) : Response.json({ synthetic: true });
    let r = result(await h.run());
    expect(r.failures).toContainEqual(expect.objectContaining({ code: 'access-denied', mode: 'NLR' }));
    expect(h.state.token).toBeUndefined();
    expect(JSON.stringify(entries(r))).not.toContain('Invalid token');
    expect(entries(r).filter(e => e.status === 'ok' && e.method === 'getVehicleLocations')).toHaveLength(1); // BUS; NLR was this poll's rail mode
    delete h.answers.getVehicleLocations; h.time(NOW + 42_000); r = result(await h.run());
    expect(r.failures).toEqual([]);
    expect(h.calls.filter(c => c.method === 'authenticateUser')).toHaveLength(2);
  });

  it.each(['json', 'http'])('pauses every call for a full hour after a %s rate limit', async kind => {
    const h = harness();
    h.answers.getBusDV = () => kind === 'json' ? Response.json({ errorMessage: 'Daily usage limit:40000.' }) : new Response('', { status: 429 });
    expect(result(await h.run()).failures.map(f => f.code)).toContain('rate-limited');
    const before = h.calls.length, reservation = structuredClone(h.state.budget);
    for (const offset of [42_000, HOUR - 1]) {
      h.time(NOW + offset); const r = result(await h.run());
      expect(r.failures.map(f => f.code)).toEqual(['rate-limited']);
      expect(r.responses).toEqual([]);
      expect(h.calls).toHaveLength(before);
      expect(h.state.budget).toEqual(reservation);
    }
    delete h.answers.getBusDV; h.time(NOW + HOUR);
    expect(result(await h.run()).failures).toEqual([]);
    expect(h.calls.length).toBeGreaterThan(before);
  });

  it('enforces a streamed cap without trusting Content-Length or saving a prefix', async () => {
    const h = harness(); let cancelled = false;
    h.answers.getBusDV = () => new Response(new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(new Uint8Array(2 * 1024 * 1024)); c.enqueue(new Uint8Array([1])); },
      cancel() { cancelled = true; },
    }), { headers: { 'Content-Length': '1' } });
    const r = result(await h.run());
    expect(r.failures.map(f => f.code)).toEqual(['response-too-large']);
    expect(entries(r).find(e => e.method === 'getBusDV')).toEqual(expect.objectContaining({ status: 'response-too-large' }));
    expect(entries(r).find(e => e.method === 'getBusDV')!.base64).toBeUndefined();
    expect(cancelled).toBe(true);
  });

  it('returns request-ceiling before all I/O when mandatory calls cannot fit', async () => {
    const h = harness(); h.state.budget.hours[Math.floor(NOW / HOUR)] = BUSDV_REQUEST_LIMIT - 2;
    expect(await h.run()).toBe('request-ceiling');
    expect(h.calls).toEqual([]);
    expect(h.state.mints).toEqual([]);
    expect(h.state.lastPollAt).toBeUndefined();
  });

  it('reduces board work to protect vehicles near the ceiling', async () => {
    const h = harness(); h.state.budget.hours[Math.floor(NOW / HOUR)] = BUSDV_REQUEST_LIMIT - 11;
    const r = result(await h.run());
    expect(r.failures).toEqual([]);
    expect(h.calls).toHaveLength(11); // Authentication, two vehicles (BUS and one light rail mode) and eight daily calls.
    expect(h.calls.some(c => c.method === 'getBusDV')).toBe(false);
  });

  it('skips the extra Port Authority board when only the calls reserved for later polls are left (Greptile on #339)', async () => {
    const h = harness(); h.state.budget.hours[Math.floor(NOW / HOUR)] = BUSDV_REQUEST_LIMIT - 20;
    result(await h.run());
    expect(h.calls.some(c => c.method === 'getBusDV')).toBe(false);
  });

  // it.for passes each row whole; it.each would spread an array row into separate arguments (CodeRabbit, #324).
  it.for<unknown>([{}, [], [{ bus_terminal_code: 'S001' }, {}], [{ bus_terminal_code: 42 }], [{ bus_terminal_code: ' ' }]])(
    'keeps the previous location list on a malformed daily answer %j', async bad => {
      expect(bad).toBeDefined();
      const h = harness(); h.state.locations = ['S100', 'S200'];
      h.answers.getLocations = () => Response.json(bad);
      const r = result(await h.run());
      expect(h.state.locations).toEqual(['S100', 'S200']);
      expect(r.failures).toContainEqual(expect.objectContaining({ feed: 'busdv-getLocations', mode: 'BUS', code: 'invalid-response' }));
      expect(r.responses.filter(v => String(v.feed) === 'busdv-getLocations')).toHaveLength(4);
    });

  it('parses only the documented code field, trims and deduplicates, and refuses malformed text', () => {
    expect(busDvLocationCodes(encode('[{"bus_terminal_code":" S002 "},{"bus_terminal_code":"S001"},{"bus_terminal_code":"S002"}]'))).toEqual(['S001', 'S002']);
    expect(busDvLocationCodes(encode('[{"code":"PABT"}]'))).toBeUndefined();
    expect(busDvLocationCodes(encode('bad JSON'))).toBeUndefined();
    expect(busDvLocationCodes(new Uint8Array([0xff]))).toBeUndefined();
    expect(busDvLocationCodes(encode('[{"bus_terminal_code":"synthetic / code"}]'))).toEqual(['synthetic / code']);
  });

  it('retries malformed location discovery after one hour, without discarding the raw answer', async () => {
    const h = harness(); h.state.locations = ['S001'];
    h.answers.getLocations = c => c.fields.mode === 'BUS' ? Response.json({ unexpected: true }) : Response.json([]);
    result(await h.run());
    expect(h.state.ok['getLocations:BUS']).toBeUndefined();
    h.time(NOW + HOUR); const r = result(await h.run());
    expect(h.calls.filter(c => c.method === 'getLocations' && c.fields.mode === 'BUS')).toHaveLength(2);
    expect(h.state.locations).toEqual(['S001']);
    // An empty light rail list is malformed too, so those lines are asked again in an hour as well.
    expect(r.responses.filter(v => String(v.feed) === 'busdv-getLocations').map(v => v.label)).toEqual(['BUS', 'NLR', 'HBLR', 'RL']);
  });

  // Jeff, Nov 28, 2026: "do the light rail boards". Synthetic station codes only.
  it('adds each light rail line\'s stations to the boards, after the bus boards', async () => {
    const h = harness();
    h.answers.getLocations = c => Response.json(({ BUS: ['B2', 'B1'], NLR: ['N1', 'B1'], HBLR: ['H1'], RL: ['R1'] } as Record<string, string[]>)[String(c.fields.mode)]!
      .map((code: string) => ({ bus_terminal_code: code })));
    result(await h.run());
    expect(h.state.locations).toEqual(['B1', 'B2']);
    expect(h.state.railLocations).toEqual({ NLR: ['B1', 'N1'], HBLR: ['H1'], RL: ['R1'] });
    // The first poll had only the default PABT board; from then on the lists drive the boards.
    for (let n = 1; n <= 40; n++) { h.time(NOW + n * HISTORY_INTERVAL_MS); result(await h.run()); }
    // The Port Authority gate board rides along every 2 minutes (#339); the rotation is the rest.
    const asked = h.calls.filter(c => c.method === 'getBusDV' && c.at > NOW && c.fields.stop !== 'PABT').map(c => c.fields.stop!);
    expect(asked.slice(0, 5)).toEqual(['B1', 'B2', 'N1', 'H1', 'R1']);
  });

  it('keeps a light rail line\'s last good station list when its daily answer is bad', async () => {
    const h = harness(); h.state.railLocations = { HBLR: ['H1', 'H2'] };
    h.answers.getLocations = c => c.fields.mode === 'HBLR' ? Response.json([{ bus_terminal_code: 7 }]) : Response.json([{ bus_terminal_code: 'X1' }]);
    const r = result(await h.run());
    expect(h.state.railLocations).toEqual({ HBLR: ['H1', 'H2'], NLR: ['X1'], RL: ['X1'] });
    expect(r.failures).toContainEqual(expect.objectContaining({ feed: 'busdv-getLocations', mode: 'HBLR', code: 'invalid-response' }));
    expect(h.state.ok['getLocations:HBLR']).toBeUndefined();
    expect(h.state.ok['getLocations:NLR']).toBe(NOW);
  });

  it.each([{ errorMessage: 'Authentication failed' }, { error: 'Invalid token' }, 'Invalid token'])('refuses a small JSON error envelope %j', async envelope => {
    const h = harness(); h.answers.getBusDV = () => Response.json(envelope);
    const r = result(await h.run());
    expect(r.failures.map(f => f.code)).toEqual(['access-denied']);
    expect(h.state.token).toBeUndefined();
    expect(entries(r).find(e => e.method === 'getBusDV')!.text).toBeUndefined();
  });

  it('checks the inclusive 16 KiB error boundary and preserves ordinary departure messages', async () => {
    const h = harness(), body = JSON.stringify({ errorMessage: 'Invalid token' }).padEnd(16 * 1024, ' ');
    h.answers.getBusDV = () => new Response(body);
    expect(result(await h.run()).failures.map(f => f.code)).toEqual(['access-denied']);
    h.answers.getBusDV = () => Response.json({ message: { message: 'No synthetic departures' }, DVTrip: [] });
    h.time(NOW + 42_000);
    const r = result(await h.run());
    expect(r.failures).toEqual([]);
    expect(entries(r).filter(e => e.method === 'getBusDV').every(e => e.status === 'ok')).toBe(true);
  });

  it.each(['not JSON', '{}', '{"Authenticated":"True","UserToken":""}'])('refuses malformed authentication without issuing data calls (%s)', async body => {
    const h = harness(); h.answers.authenticateUser = () => new Response(body);
    const r = result(await h.run());
    expect(r.failures.length).toBeGreaterThan(0);
    expect(r.failures.every(f => ['access-denied', 'invalid-response'].includes(f.code))).toBe(true);
    expect(h.calls).toHaveLength(1);
    expect(h.state.token).toBeUndefined();
  });

  it('retries only failed daily calls after one hour and keeps their mode labels', async () => {
    const h = harness();
    h.answers.getBusRoutes = c => c.fields.mode === 'RL' ? new Response('', { status: 503 }) : Response.json([]);
    result(await h.run());
    h.time(NOW + HOUR - 1); result(await h.run());
    expect(h.calls.filter(c => c.method === 'getBusRoutes')).toHaveLength(4);
    delete h.answers.getBusRoutes; h.time(NOW + HOUR + 42_000);
    const r = result(await h.run());
    expect(h.calls.filter(c => c.method === 'getBusRoutes')).toHaveLength(5);
    expect(r.responses.filter(v => String(v.feed) === 'busdv-getBusRoutes').map(v => v.label)).toEqual(['RL']);
  });

  it('asks a daily call again in an hour when the raw archive could not take its answer (CodeRabbit, #324)', async () => {
    const h = harness();
    result(await h.run(false));
    h.time(NOW + HOUR - 1); result(await h.run());
    expect(h.calls.filter(c => c.method === 'getBusRoutes')).toHaveLength(4);
    h.time(NOW + HOUR + 42_000); result(await h.run());
    expect(h.calls.filter(c => c.method === 'getBusRoutes')).toHaveLength(8);
    h.time(NOW + 2 * HOUR + 84_000); result(await h.run());
    expect(h.calls.filter(c => c.method === 'getBusRoutes')).toHaveLength(8);
  });

  it.each([TOKEN, USER, PASSWORD, encodeURIComponent(PASSWORD)])('refuses an echoed secret without redacting the evidence (%s)', async secret => {
    const h = harness(); h.answers.getBusDV = () => Response.json({ synthetic: secret });
    const r = result(await h.run());
    expect(r.failures.map(f => f.code)).toEqual(['invalid-response']);
    for (const response of r.responses) expect(new TextDecoder().decode(response.bytes)).not.toContain(secret);
  });

  it('refuses configuration without spending requests or mint attempts', async () => {
    const h = harness(); h.credentials.NJT_API_PASSWORD = '';
    const r = result(await h.run());
    expect(r.failures.map(f => f.code)).toEqual(['configuration-missing']);
    expect(h.calls).toEqual([]);
    expect(h.state.budget.hours).toEqual({});
    expect(h.state.mints).toEqual([]);
  });

  it('counts failed mints, stops after three in a rolling day, and does not reset at midnight', async () => {
    const h = harness(); h.answers.authenticateUser = () => new Response('', { status: 401 });
    for (const offset of [0, HOUR, 2 * HOUR]) {
      h.time(NOW + offset);
      expect(result(await h.run()).failures.every(f => f.code === 'access-denied')).toBe(true);
    }
    expect(h.calls).toHaveLength(3);
    h.time(NOW + 12 * HOUR);
    expect(result(await h.run()).failures.map(f => f.code)).toEqual(['token-limit']);
    expect(h.calls).toHaveLength(3);
    h.time(NOW + DAY);
    expect(result(await h.run()).failures.every(f => f.code === 'access-denied')).toBe(true);
    expect(h.calls).toHaveLength(4);
  });

  it('a short login outage spends two logins and keeps the third for an hour later (Neon DEEP Nov 26)', async () => {
    const h = harness(); h.answers.authenticateUser = () => new Response('', { status: 401 });
    for (const offset of [0, 42_000, 84_000]) { h.time(NOW + offset); await h.run(); }
    expect(h.calls.filter(c => c.method === 'authenticateUser')).toHaveLength(2);
    expect(h.state.mints).toEqual([NOW, NOW + 42_000]);
    h.time(NOW + 42_000 + HOUR); await h.run();
    expect(h.calls.filter(c => c.method === 'authenticateUser')).toHaveLength(3);
  });

  it('keeps conservative hourly requests across the rolling boundary', async () => {
    const h = harness();
    h.state.budget.hours[Math.floor((NOW - DAY) / HOUR)] = BUSDV_REQUEST_LIMIT;
    expect(await h.run()).toBe('request-ceiling');
    h.time(NOW + HOUR);
    expect(result(await h.run()).failures).toEqual([]);
  });

  it('spaces polls, checkpoints all requests before I/O, and refuses duplicate or superseded plans', async () => {
    const h = harness(), a = h.archive(), p = a.prepare(NOW) as BusDvPlan;
    expect(h.calls).toEqual([]);
    // Every request, the token mint and the BUS retry's spare call are counted before any I/O (Codex on #366).
    expect(p.retrySpare).toBe(true);
    expect(Object.values(h.state.budget.hours).reduce((x, y) => x + y, 0)).toBe(p.requests.length + 2);
    expect(h.state.mints).toEqual([NOW]);
    expect(a.prepare(NOW + HISTORY_INTERVAL_MS - 1)).toBeUndefined();
    result(await a.collect(p)); const count = h.calls.length;
    expect((await a.collect(p)).failures.map(f => f.code)).toEqual(['invalid-response']);
    expect(h.calls).toHaveLength(count);
    h.time(NOW + 42_000); const p2 = a.prepare(NOW + 42_000) as BusDvPlan;
    h.time(NOW + 84_000); a.prepare(NOW + 84_000);
    expect((await a.collect(p2)).failures.map(f => f.code)).toEqual(['invalid-response']);
    expect(h.calls).toHaveLength(count);
  });

  it.each([{ status: 302, code: 'http-error' }, { status: 401, code: 'access-denied' },
    { status: 403, code: 'access-denied' }, { status: 500, code: 'http-error' }])('refuses HTTP $status as $code without saving error bodies', async ({ status, code }) => {
    const h = harness(); h.answers.getBusDV = () => new Response('unsafe diagnostic body', { status, headers: { Location: 'https://example.invalid' } });
    const r = result(await h.run());
    expect(r.failures.map(f => f.code)).toEqual([code]);
    expect(JSON.stringify(entries(r))).not.toContain('unsafe diagnostic body');
  });

  it('uses fixed network failure codes instead of exception messages', async () => {
    const h = harness(); h.answers.getBusDV = () => { throw new Error(PASSWORD); };
    const r = result(await h.run());
    expect(r.failures.map(f => f.code)).toEqual(['network-error']);
    expect(JSON.stringify(r.failures)).not.toContain(PASSWORD);
  });

  it.each(['fetch', 'stream'])('bounds a stalled %s even when it ignores AbortSignal', async kind => {
    vi.useFakeTimers();
    try {
      const h = harness();
      h.answers.getBusDV = () => kind === 'fetch' ? new Promise<Response>(() => {})
        : new Response(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(encode('partial')); } }));
      const pending = h.run();
      await vi.advanceTimersByTimeAsync(19_999);
      let done = false; void pending.then(() => { done = true; });
      await Promise.resolve(); expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const r = result(await pending);
      expect(r.failures.map(f => f.code)).toEqual(['timed-out']);
      expect(entries(r).some(e => e.text === 'partial')).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  // Neon review of #304, Nov 26, 2026.
  it.each([{ errorMessage: null, DVTrip: [] }, { errorMessage: '', DVTrip: [] }, { Error: false }])('keeps a board whose error field is empty (%j) and keeps the token', async body => {
    const h = harness(); h.answers.getBusDV = () => Response.json(body);
    const r = result(await h.run());
    expect(r.failures).toEqual([]);
    expect(entries(r).find(e => e.method === 'getBusDV')).toMatchObject({ status: 'ok', text: JSON.stringify(body) });
    expect(h.state.token?.value).toBe(TOKEN);
  });

  it('refuses any other error text without dropping the token, so no daily mint is spent', async () => {
    const h = harness(); h.answers.getBusDV = () => Response.json({ errorMessage: 'Synthetic server problem' });
    const r = result(await h.run());
    expect(r.failures.map(f => f.code)).toEqual(['invalid-response']);
    expect(entries(r).find(e => e.method === 'getBusDV')!.text).toBeUndefined();
    expect(h.state.token?.value).toBe(TOKEN);
    h.time(NOW + 42_000); await h.run();
    expect(h.calls.filter(c => c.method === 'authenticateUser')).toHaveLength(1);
  });

  it.each(['<html><body>Service unavailable</body></html>', '﻿  <?xml version="1.0"?><error/>', 'Service Unavailable'])('never saves a markup page as data, and retries a daily call an hour later (%s)', async page => {
    const h = harness(); h.answers.getBusRoutes = () => new Response(page);
    const r = result(await h.run());
    expect(r.failures.filter(f => f.feed === 'busdv-getBusRoutes').map(f => f.code)).toEqual(VEHICLE_MODES.map(() => 'invalid-response'));
    expect(r.responses.some(v => String(v.feed) === 'busdv-getBusRoutes')).toBe(false);
    delete h.answers.getBusRoutes; h.time(NOW + HOUR);
    result(await h.run());
    expect(h.calls.filter(c => c.method === 'getBusRoutes')).toHaveLength(2 * VEHICLE_MODES.length);
  });

  it('sends nothing more in a poll once a sibling is rate limited', async () => {
    const h = harness(); h.answers.getVehicleLocations = c => c.fields.mode === 'BUS' ? new Response('', { status: 429 }) : Response.json({ synthetic: true });
    const r = result(await h.run());
    // BUS vehicles and the next call start together on the two connections; nothing after them is sent.
    expect(h.calls.map(c => c.method)).toHaveLength(3);
    expect(h.calls.slice(0, 2).map(c => c.method)).toEqual(['authenticateUser', 'getVehicleLocations']);
    const refused = entries(r).filter(e => e.status !== 'ok');
    expect(refused.every(e => e.status === 'rate-limited')).toBe(true);
    // The sibling that got an answer is a daily list, saved on its own, so every poll entry is refused:
    // BUS vehicles with its 429 and the rest unsent (Neon Nov30 a asked for a count check here).
    expect(refused.length).toBe(entries(r).length);
    expect(r.responses.filter(v => String(v.feed) === 'busdv-getLocations')).toHaveLength(1);
    expect(r.failures.filter(f => f.code === 'rate-limited').length).toBe(refused.length);
  });

  describe('one more ask for a failed BUS vehicle call (Jeff via the Control Center, Dec 2, 2026)', () => {
    const busCalls = (h: ReturnType<typeof harness>) => h.calls.filter(c => c.method === 'getVehicleLocations' && c.fields.mode === 'BUS');
    const spent = (h: ReturnType<typeof harness>) => Object.values(h.state.budget.hours).reduce((x, y) => x + y, 0);

    it.each([
      ['a server error', () => new Response('upstream details', { status: 503 }), 'http-error'],
      ['a dropped connection', () => { throw new Error('socket closed'); }, 'network-error'],
    ] as const)('asks once more after %s, keeps both answers and the alert, and counts the extra call', async (_, first, code) => {
      const h = harness(); let n = 0;
      h.answers.getVehicleLocations = c => c.fields.mode === 'BUS' && n++ === 0 ? first() : Response.json([{ VehicleID: '1' }]);
      const r = result(await h.run());
      expect(busCalls(h)).toHaveLength(2);
      expect(busCalls(h)[1]!.fields).toEqual(busCalls(h)[0]!.fields);
      expect(entries(r).filter(e => e.method === 'getVehicleLocations' && e.mode === 'BUS').map(e => e.status)).toEqual([code, 'ok']);
      expect(r.failures).toEqual([expect.objectContaining({ feed: 'busdv-getVehicleLocations', mode: 'BUS', code })]);
      expect(h.state.coverage?.BUS).toBeDefined();
      expect(spent(h)).toBe(h.calls.length);
    });

    it('asks only once more, even when the second ask fails too', async () => {
      const h = harness(); h.answers.getVehicleLocations = c => c.fields.mode === 'BUS' ? new Response('', { status: 502 }) : Response.json([]);
      const r = result(await h.run());
      expect(busCalls(h)).toHaveLength(2);
      expect(r.failures.filter(f => f.mode === 'BUS').map(f => f.code)).toEqual(['http-error', 'http-error']);
      expect(spent(h)).toBe(h.calls.length);
    });

    it.each([
      ['a refused token', () => new Response('', { status: 401 })],
      ['a rate limit', () => new Response('', { status: 429 })],
      ['a bad answer', () => Response.json({ errorMessage: 'Synthetic server problem' })],
    ])('never asks again after %s', async (_, first) => {
      const h = harness(); h.answers.getVehicleLocations = c => c.fields.mode === 'BUS' ? first() : Response.json([]);
      result(await h.run());
      expect(busCalls(h)).toHaveLength(1);
      expect(spent(h)).toBe(h.calls.length);
    });

    it('never asks again for a light rail mode', async () => {
      const h = harness(); h.answers.getVehicleLocations = c => c.fields.mode === 'BUS' ? Response.json([]) : new Response('', { status: 503 });
      result(await h.run());
      expect(h.calls.filter(c => c.method === 'getVehicleLocations')).toHaveLength(2);
    });

    it('never asks again once the 12 second start window has closed', async () => {
      const h = harness();
      h.answers.getVehicleLocations = c => { if (c.fields.mode === 'BUS') { h.time(NOW + 12_000); return new Response('', { status: 503 }); } return Response.json([]); };
      result(await h.run());
      expect(busCalls(h)).toHaveLength(1);
      expect(spent(h)).toBe(h.calls.length);
    });

    it('never asks again when the request ceiling left no room for the spare call', async () => {
      // Fill the rolling day a little more each try, until a poll still fits but its spare call does not.
      let h = harness(), a = h.archive(), plan: ReturnType<typeof a.prepare>;
      for (let room = 40; ; room--) {
        if (room === 0) throw new Error('no poll without its spare');
        h = harness(); h.answers.getVehicleLocations = c => c.fields.mode === 'BUS' ? new Response('', { status: 503 }) : Response.json([]);
        h.state.budget.hours[String(Math.floor(NOW / HOUR) - 1)] = BUSDV_REQUEST_LIMIT - room;
        a = h.archive(); plan = a.prepare(NOW);
        if (plan && typeof plan !== 'string' && !plan.retrySpare) break;
      }
      if (!plan || typeof plan === 'string') throw new Error('poll refused');
      expect(plan.requests.some(r => r.method === 'getVehicleLocations' && r.mode === 'BUS')).toBe(true);
      await a.collect(plan);
      expect(busCalls(h)).toHaveLength(1);
    });

    it('keeps the spare counted when it is used and gives it back when it is not', async () => {
      const total = (h: ReturnType<typeof harness>) => Object.values(h.state.budget.hours).reduce((x, y) => x + y, 0);
      const used = harness(); let first = true;
      used.answers.getVehicleLocations = c => c.fields.mode === 'BUS' && first ? (first = false, new Response('', { status: 503 })) : Response.json([]);
      const a = used.archive(), plan = a.prepare(NOW);
      if (!plan || typeof plan === 'string') throw new Error('poll refused');
      const reserved = total(used);
      await a.collect(plan);
      expect(busCalls(used)).toHaveLength(2);
      expect(total(used)).toBe(reserved);
      const idle = harness(), b = idle.archive(), p2 = b.prepare(NOW);
      if (!p2 || typeof p2 === 'string') throw new Error('poll refused');
      const before = total(idle);
      await b.collect(p2);
      expect(busCalls(idle)).toHaveLength(1);
      expect(total(idle)).toBe(before - 1);
    });
  });

  it('starts nothing 12 seconds into its turn, so a slow NJ Transit cannot hold the live bus poll', async () => {
    const h = harness();
    h.answers.getVehicleLocations = c => { if (c.fields.mode === 'BUS') h.time(NOW + 12_000); return Response.json({ synthetic: true }); };
    const r = result(await h.run());
    // The clock reached 12 s as the first call was sent, so the second lane sends nothing either.
    expect(h.calls.filter(c => c.method !== 'authenticateUser')).toHaveLength(1);
    expect(entries(r).filter(e => e.status === 'ok')).toHaveLength(1);
    expect(r.failures.length).toBe(entries(r).length - 1);
    expect(r.failures.every(f => f.code === 'timed-out')).toBe(true);
    // Calls never sent give their reservation back; the login and the one sent call stay counted (Neon Nov30 a).
    expect(Object.values(h.state.budget.hours).reduce((x, y) => x + y, 0)).toBe(h.calls.length);
  });

  it('asks BUS and one light rail mode a poll, in turn NLR, HBLR, RL, whatever the answers hold (Control Center, Dec 1)', async () => {
    const h = harness(5);
    const statewide = [{ VehicleLat: 40.76, VehicleLong: -73.99, VehicleDistanceMiles: 30 }, { VehicleLat: 39.36, VehicleLong: -74.44, VehicleDistanceMiles: 75 }];
    // Answers switch each poll between repeating the BUS list, a smaller list BUS also holds, and a list of their own,
    // so no answer content can change which mode is asked (the old railSame skip rule, Neon Nov30 a, Greptile and Codex on #341).
    const rail = [statewide, [statewide[0]], [{ VehicleLat: 40.73, VehicleLong: -74.03, VehicleDistanceMiles: 2 }]];
    let poll = 0;
    h.answers.getVehicleLocations = c => Response.json(c.fields.mode === 'BUS' ? statewide : rail[poll % rail.length]);
    const asked: string[][] = [];
    for (; poll < 7; poll++) {
      const at = NOW + poll * HISTORY_INTERVAL_MS; h.time(at);
      expect(result(await h.run()).failures).toEqual([]);
      asked.push(h.calls.filter(c => c.at === at && c.method === 'getVehicleLocations').map(c => c.fields.mode!));
    }
    expect(asked).toEqual([['BUS', 'NLR'], ['BUS', 'HBLR'], ['BUS', 'RL'], ['BUS', 'NLR'], ['BUS', 'HBLR'], ['BUS', 'RL'], ['BUS', 'NLR']]);
  });

  it('asks each light rail mode exactly once over 3 polls, with exactly 2 vehicle calls a poll (Control Center, Dec 1)', async () => {
    const h = harness(5), rail: string[] = [];
    for (let n = 0; n < 3; n++) {
      const at = NOW + n * HISTORY_INTERVAL_MS; h.time(at);
      expect(result(await h.run()).failures).toEqual([]);
      const vehicles = h.calls.filter(c => c.at === at && c.method === 'getVehicleLocations');
      expect(vehicles).toHaveLength(2);
      expect(vehicles.filter(c => c.fields.mode === 'BUS')).toHaveLength(1);
      rail.push(...vehicles.filter(c => c.fields.mode !== 'BUS').map(c => c.fields.mode!));
    }
    expect([...rail].sort()).toEqual(['HBLR', 'NLR', 'RL']);
  });

  it('ends a hung call by 20 seconds into the turn even when its own limit is longer', async () => {
    vi.useFakeTimers();
    try {
      const h = harness(300, 60_000);
      for (const m of ['getVehicleLocations', 'getLocations', 'getBusRoutes', 'getBusDV']) h.answers[m] = () => new Promise<Response>(() => {});
      const pending = h.run();
      let done = false; void pending.then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(19_999); expect(done).toBe(false);
      // The archive's clock moves with the timers, so the queued calls see the spent turn.
      h.time(NOW + 20_000);
      await vi.advanceTimersByTimeAsync(1);
      const r = result(await pending);
      expect(h.calls.filter(c => c.method !== 'authenticateUser')).toHaveLength(2);
      expect(r.failures.length).toBe(entries(r).length);
      expect(r.failures.every(f => f.code === 'timed-out')).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('sends boards before the rail vehicle call, so slow statewide answers cannot starve them (Nov 30, 2026; Control Center, Dec 1)', async () => {
    const h = harness();
    let clock = NOW;
    // Each vehicle answer takes 7 s, as the full statewide list did on Nov 30; boards answer at once.
    h.answers.getVehicleLocations = () => { clock += 7_000; h.time(clock); return Response.json({ synthetic: true }); };
    const r = result(await h.run());
    const boards = entries(r).filter(e => e.method === 'getBusDV');
    expect(boards.length).toBeGreaterThan(0);
    expect(boards.every(e => e.status === 'ok')).toBe(true);
    expect(entries(r).find(e => e.method === 'getVehicleLocations' && e.mode === 'BUS')!.status).toBe('ok');
    // With one rail mode a poll, both slow vehicle calls now start inside the 12 s window.
    const vehicles = entries(r).filter(e => e.method === 'getVehicleLocations');
    expect(vehicles.map(e => [e.mode, e.status])).toEqual([['BUS', 'ok'], ['NLR', 'ok']]);
    expect(h.calls.filter(c => c.method === 'getVehicleLocations').map(c => c.at - NOW).every(t => t < 12_000)).toBe(true);
  });

  it('asks a board that never started first on the next poll', async () => {
    const h = harness();
    await h.run(); // first poll fills the stop list
    h.time(NOW + HISTORY_INTERVAL_MS);
    const before = h.state.cursor;
    let sent = 0;
    h.answers.getBusDV = () => { if (++sent === 2) h.time(NOW + HISTORY_INTERVAL_MS + 12_000); return Response.json({ synthetic: true }); };
    const r = result(await h.run());
    const skipped = entries(r).filter(e => e.method === 'getBusDV' && e.status === 'timed-out');
    expect(skipped.length).toBeGreaterThan(0);
    const list = h.state.locations!;
    expect(list[h.state.cursor]).toBe(skipped.map(e => e.stop!).sort((a, b) => list.indexOf(a) - list.indexOf(b)).find(
      stop => list.indexOf(stop) >= before) ?? skipped[0]!.stop);
  });

  it('asks a light rail board that never started first on the next poll (Codex, Greptile on #329)', async () => {
    const h = harness();
    await h.run(); // first poll fills the lists
    h.state.locations = ['B1']; h.state.railLocations = { NLR: Array.from({ length: 60 }, (_, i) => `N${i + 1}`) }; h.state.cursor = 1;
    h.time(NOW + HISTORY_INTERVAL_MS);
    let sent = 0;
    h.answers.getBusDV = () => { if (++sent === 1) h.time(NOW + HISTORY_INTERVAL_MS + 12_000); return Response.json({ synthetic: true }); };
    const r = result(await h.run());
    const boards = entries(r).filter(e => e.method === 'getBusDV').map(e => [e.stop, e.status]);
    expect(boards).toEqual([['N1', 'ok'], ['N2', 'timed-out'], ['N3', 'timed-out']]); // N2 never started inside the window
    expect(boardLocations(h.state)[h.state.cursor]).toBe('N2');
  });

  it('each light rail area reaches both end stations of its line', () => {
    // End and outlying stations from NJGIN "Light Rail Stations of NJT" (services1.arcgis.com/ze0XBzU1FXj94DJq,
    // checked Dec 2, 2026; rounded to 4 places). Straight-line reach is right
    // here because the radius is a straight-line search circle, not a trip.
    const stations: Record<'HBLR' | 'NLR' | 'RL', [number, number][]> = {
      HBLR: [[40.6543, -74.1289], [40.7873, -74.0313], [40.7341, -74.0292], [40.7146, -74.0876]],
      NLR: [[40.7349, -74.1635], [40.7805, -74.188], [40.7472, -74.1715]],
      RL: [[40.2184, -74.7551], [39.9409, -75.1285]],
    };
    const miles = (a: [number, number], b: [number, number]) => {
      const r = Math.PI / 180, dLat = (b[0] - a[0]) * r, dLon = (b[1] - a[1]) * r;
      const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLon / 2) ** 2;
      return 3958.8 * 2 * Math.asin(Math.sqrt(h));
    };
    for (const [mode, points] of Object.entries(stations) as ['HBLR' | 'NLR' | 'RL', [number, number][]][]) {
      const a = VEHICLE_AREAS[mode], center: [number, number] = [Number(a.lat), Number(a.lon)];
      const reach = Number(a.radius) / 5280;
      for (const p of points) expect(miles(center, p), `${mode} ${p}`).toBeLessThan(reach - 1);
    }
  });

  describe('vehicle coverage on the status page (statewide radius check)', () => {
    const rows = (...r: unknown[]) => encode(JSON.stringify(r));
    it('counts vehicles and rounds the extents outward, from string or number fields', () => {
      expect(busDvCoverage(rows(
        { VehicleID: 'SYN1', VehicleLat: '40.7581', VehicleLong: '-73.9912', VehicleDistanceMiles: '159456' },
        { VehicleID: 'SYN2', VehicleLat: 39.3611, VehicleLong: -74.4417, VehicleDistanceMiles: 396000 },
        { VehicleID: 'SYN3', VehicleLat: 'x', VehicleLong: '-74.1', VehicleDistanceMiles: '' },
        'not a row', null, { errorMessage: 'synthetic note' },
      ))).toEqual({ vehicles: 3, rows: 3, railVehicles: 0, maxMiles: 75, lat: [39.3, 40.8], lon: [-74.5, -73.9] });
    });
    it('counts a vehicle with no GPS fix (0,0) but never widens the reach to it (Neon Nov27 a)', () => {
      expect(busDvCoverage(rows({ VehicleLat: 0, VehicleLong: '0' }, { VehicleLat: '40.9', VehicleLong: '-74.1' })))
        .toEqual({ vehicles: 2, rows: 2, railVehicles: 0, maxMiles: null, lat: [40.9, 40.9], lon: [-74.1, -74.1] });
    });
    it('reports an empty list as zero vehicles, and refuses anything that is not a JSON array', () => {
      expect(busDvCoverage(encode('\ufeff[]'))).toEqual({ vehicles: 0, rows: 0, railVehicles: 0, maxMiles: null, lat: null, lon: null });
      for (const text of ['{"synthetic":1}', '<html></html>', '', '[1,']) expect(busDvCoverage(encode(text))).toBeUndefined();
      expect(busDvCoverage(new Uint8Array([0xff, 0x5b, 0x5d]))).toBeUndefined();
    });
    it('rejects out-of-range coordinates instead of widening the extents', () => {
      expect(busDvCoverage(rows({ VehicleLat: 400, VehicleLong: -74, VehicleDistanceMiles: -3 }, { VehicleLat: '40.0', VehicleLong: '-74.0' })))
        .toEqual({ vehicles: 2, rows: 2, railVehicles: 0, maxMiles: null, lat: [40, 40], lon: [-74, -74] });
    });
    it('counts each VehicleID once when NJ Transit repeats a record (Control Center R2 check, Nov 30)', () => {
      const bus = { VehicleID: '9001', VehicleRoute: '165', VehicleLat: '40.8', VehicleLong: '-74.0' };
      const train = { VehicleID: 'SynRail 1', VehicleRoute: 'SynLR', VehicleLat: '40.0', VehicleLong: '-74.8' };
      const letteredBus = { VehicleID: 'SYN 12345', VehicleRoute: '136', VehicleLat: '40.1', VehicleLong: '-74.2' };
      expect(busDvCoverage(rows(bus, bus, bus, bus, bus, train, train, letteredBus, { VehicleLat: '40.5', VehicleLong: '-74.1' })))
        .toMatchObject({ vehicles: 4, rows: 9, railVehicles: 1 });
    });
    it('flags a light rail mode that repeats the BUS list or holds no light rail car, one mode a poll (Control Center, Nov 30 and Dec 1)', async () => {
      const h = harness();
      const bus = { VehicleID: '9001', VehicleRoute: '165', VehicleLat: '40.8', VehicleLong: '-74.0' };
      const train = { VehicleID: 'SynRail 1', VehicleRoute: 'SynLR', VehicleLat: '40.0', VehicleLong: '-74.8' };
      h.answers.getVehicleLocations = c => Response.json(c.fields.mode === 'BUS' || c.fields.mode === 'HBLR' ? [bus, bus, train]
        : c.fields.mode === 'RL' ? [train] : [bus]);
      // Three polls ask NLR, HBLR and RL in turn; the label still comes from each mode's own last answer.
      for (let n = 0; n < 3; n++) { h.time(NOW + n * HISTORY_INTERVAL_MS); result(await h.run()); }
      const status = busDvCoverageStatus(h.state)!;
      expect(status.BUS!.lightRail).toBeUndefined();
      expect(status.HBLR!.lightRail).toBe('same-as-bus');
      expect(status.NLR!.lightRail).toBe('none');
      expect(status.RL!.lightRail).toBe('ok');
      expect(status.HBLR).toMatchObject({ vehicles: 2, rows: 3, railVehicles: 1 });
      expect(JSON.stringify(status)).not.toContain('SynRail');
    });
    it('keeps each mode\'s last good answer, and the public copy has no token, IDs or exact positions', async () => {
      const h = harness();
      h.answers.getVehicleLocations = c => c.fields.mode === 'BUS'
        ? Response.json([{ VehicleID: 'SYN-BUS-7', VehicleLat: '40.8912', VehicleLong: '-74.0431', VehicleDistanceMiles: '276672' }])
        : c.fields.mode === 'RL' ? new Response('<html>maintenance</html>') : Response.json([]);
      result(await h.run());
      const first = busDvCoverageStatus(h.state)!;
      // A mode stored without coverage is left out instead of breaking the status page (Neon Nov27 b).
      expect(busDvCoverageStatus({ ...h.state, coverage: { ...h.state.coverage, RL: undefined } })!.RL).toBeUndefined();
      // Totals only in public (CodeRabbit, #324): the map box stays in the private state.
      expect(first.BUS).toEqual({ at: NOW, vehicles: 1, rows: 1, railVehicles: 0, maxMiles: 53 });
      expect(first.NLR).toEqual({ at: NOW, vehicles: 0, rows: 0, railVehicles: 0, maxMiles: null, lightRail: 'none' });
      expect(h.state.coverage!.BUS).toMatchObject({ lat: [40.8, 40.9], lon: [-74.1, -74] });
      expect(first.RL).toBeUndefined();
      const published = JSON.stringify(first);
      for (const secret of [TOKEN, 'SYN-BUS-7', '40.8912', '-74.0431']) expect(published).not.toContain(secret);
      // A later failed answer keeps the last good coverage and its time.
      h.time(NOW + HISTORY_INTERVAL_MS);
      h.answers.getVehicleLocations = () => new Response('busy', { status: 500 });
      result(await h.run());
      expect(busDvCoverageStatus(h.state)!.BUS).toEqual(first.BUS);
      // The copy is detached from the private state.
      busDvCoverageStatus(h.state)!.BUS!.vehicles = 99;
      expect(h.state.coverage!.BUS!.vehicles).toBe(1);
      expect(busDvCoverageStatus(newBusDvState())).toBeNull();
    });
  });

  // Jeff, Nov 28, 2026: "just the 165 to the port authority route". Synthetic board rows only.
  describe('route 165 trip stop lists', () => {
    const trip = (n: number, route = '165') => ({ public_route: route, header: 'SYNTHETIC', lanegate: '1',
      timing_point_id: 'TPSYN', sched_dep_time: `11/26/2026 12:${String(n).padStart(2, '0')}:00 PM`, internal_trip_number: `9${n}` });
    function board(rows: unknown[]) {
      const h = harness();
      h.answers.getLocations = () => Response.json([{ bus_terminal_code: 'PABT' }]);
      h.answers.getBusDV = () => Response.json({ message: [], DVTrip: rows });
      h.answers.getTripStops = call => Response.json([{ synthetic: call.fields.internal_trip_number, SchedLaneGate: '1', ManLaneGate: '' }]);
      return h;
    }
    const asked = (h: ReturnType<typeof harness>) => h.calls.filter(c => c.method === 'getTripStops');

    it('reads only route 165 rows with all three fields, exactly as sent', () => {
      const bytes = encode(JSON.stringify({ DVTrip: [trip(1), trip(2, '166'), trip(3, '165T'), { ...trip(4), internal_trip_number: '' },
        { ...trip(5), sched_dep_time: 'x'.repeat(65) }, { ...trip(6), timing_point_id: 'TP\u0000' }, { ...trip(7), public_route: ' 165 ' }] }));
      expect(busDvTripRefs(bytes).map(r => r.internal_trip_number)).toEqual(['91', '97']);
      expect(busDvTripRefs(bytes)[0]).toEqual({ timing_point_id: 'TPSYN', sched_dep_time: '11/26/2026 12:01:00 PM', internal_trip_number: '91' });
      expect(busDvTripRefs(encode(JSON.stringify([{ DVTrip: [trip(8)] }])))).toHaveLength(1);
      for (const bad of ['not json', '{}', '{"DVTrip":{}}', '[1,null]']) expect(busDvTripRefs(encode(bad))).toEqual([]);
    });

    it('asks the next poll for a board trip\'s stop list with the token and saves the answer in the private bundle', async () => {
      const h = board([trip(1), trip(2, '166')]);
      result(await h.run());
      expect(asked(h)).toEqual([]);
      h.time(NOW + HISTORY_INTERVAL_MS);
      const r = result(await h.run());
      expect(asked(h).map(c => c.fields)).toEqual([{ token: TOKEN, timing_point_id: 'TPSYN', sched_dep_time: '11/26/2026 12:01:00 PM', internal_trip_number: '91' }]);
      const saved = entries(r).find(e => e.method === 'getTripStops')!;
      expect(saved.status).toBe('ok');
      expect(JSON.parse(saved.text!)).toEqual([{ synthetic: '91', SchedLaneGate: '1', ManLaneGate: '' }]);
      expect(JSON.stringify(entries(r))).not.toContain(PASSWORD);
    });

    it(`asks at most ${TRIP_STOPS_PER_HOUR} an hour, each trip once a day, and never takes a vehicle call`, async () => {
      const h = board(Array.from({ length: 30 }, (_, n) => trip(n)));
      for (let n = 0; n < 2 * 120; n++) { h.time(NOW + n * HISTORY_INTERVAL_MS); result(await h.run()); }
      const byHour = new Map<number, number>();
      for (const c of asked(h)) byHour.set(Math.floor(c.at / HOUR), (byHour.get(Math.floor(c.at / HOUR)) ?? 0) + 1);
      expect([...byHour.values()]).toEqual([TRIP_STOPS_PER_HOUR, TRIP_STOPS_PER_HOUR]);
      const keys = asked(h).map(c => c.fields.internal_trip_number);
      expect(new Set(keys).size).toBe(keys.length);
      const polls = h.calls.filter(c => c.method === 'getVehicleLocations').length;
      expect(polls).toBe(2 * 2 * 120); // BUS and one light rail mode a poll
    });

    it('counts a failed ask, saves the failure, and does not ask that trip again', async () => {
      const h = board([trip(1)]);
      h.answers.getTripStops = () => new Response('upstream details', { status: 503 });
      result(await h.run());
      h.time(NOW + HISTORY_INTERVAL_MS);
      const r = result(await h.run());
      expect(r.failures).toContainEqual(expect.objectContaining({ feed: 'busdv-getTripStops', code: 'http-error' }));
      for (let n = 2; n < 10; n++) { h.time(NOW + n * HISTORY_INTERVAL_MS); result(await h.run()); }
      expect(asked(h)).toHaveLength(1);
    });

    it('sends no stop list ask when only the required calls fit', async () => {
      const h = board([trip(1)]);
      result(await h.run());
      h.time(NOW + HISTORY_INTERVAL_MS);
      h.state.budget.hours[Math.floor(NOW / HOUR)] = BUSDV_REQUEST_LIMIT - 4 - (h.state.token ? 0 : 1);
      result(await h.run());
      expect(asked(h)).toEqual([]);
      expect(h.state.trips!.queue).toHaveLength(1);
    });
    it('sends no stop list ask that would take a call reserved for later vehicle polls (Neon Nov28 d)', async () => {
      const h = board([trip(1)]);
      result(await h.run());
      h.time(NOW + HISTORY_INTERVAL_MS);
      h.state.budget.hours[Math.floor(NOW / HOUR)] = BUSDV_REQUEST_LIMIT - 8 - (h.state.token ? 0 : 1);
      result(await h.run());
      expect(asked(h)).toEqual([]);
      expect(h.state.trips!.queue).toHaveLength(1);
    });
  });
});

describe('Port Authority gate page (Jeff, Nov 28, 2026: "Dale served the gate himself")', () => {
  const board = { DVTrip: [
    { public_route: '166', header: '166 CRESSKILL', sched_dep_time: '11/29/2026 03:35:00 AM', lanegate: '80', departurestatus: 'in 4 mins', vehicle_id: '9999' },
    { public_route: '165', header: '165 WESTWOOD', sched_dep_time: '11/29/2026 03:50:00 AM', lanegate: '', departurestatus: 'Scheduled' },
    { public_route: '', sched_dep_time: '11/29/2026 04:00:00 AM', lanegate: '81' },
    { public_route: '163', header: 'x'.repeat(200), sched_dep_time: '11/29/2026 04:05:00 AM', lanegate: { odd: true } } ] };
  it('keeps route, destination, time, gate and status; never the bus number; odd text becomes blank', () => {
    const parsed = pabtGateRows(encode(JSON.stringify(board)))!, rows = parsed.rows;
    expect(parsed).toMatchObject({ total: 4, truncated: false });
    expect(rows).toEqual([
      { route: '166', header: '166 CRESSKILL', sched: '11/29/2026 03:35:00 AM', gate: '80', status: 'in 4 mins' },
      { route: '165', header: '165 WESTWOOD', sched: '11/29/2026 03:50:00 AM', gate: '', status: 'Scheduled' },
      { route: '163', header: '', sched: '11/29/2026 04:05:00 AM', gate: '', status: '' }]);
    expect(JSON.stringify(rows)).not.toContain('9999');
    expect(pabtGateRows(encode('not json'))).toBeUndefined();
    expect(pabtGateRows(encode('{"other":1}'))).toBeUndefined();
  });
  it('line breaks become spaces, accented text stays, and a board with no readable rows keeps the last one', () => {
    const odd = { DVTrip: [{ public_route: '166\n', header: 'CRESSKILL\r\nVIA\tTENAFLY', sched_dep_time: '11/29/2026 03:35:00 AM', lanegate: '80', departurestatus: 'Cancelado – más tarde' }] };
    expect(pabtGateRows(encode(JSON.stringify(odd)))!.rows[0]).toEqual(
      { route: '166', header: 'CRESSKILL VIA TENAFLY', sched: '11/29/2026 03:35:00 AM', gate: '80', status: 'Cancelado – más tarde' });
    expect(pabtGateRows(encode(JSON.stringify({ DVTrip: [{ public_route: '', sched_dep_time: '' }, 'odd'] })))).toBeUndefined();
    expect(pabtGateRows(encode(JSON.stringify({ DVTrip: [] })))).toEqual({ rows: [], total: 0, truncated: false });
  });
  it('a very busy board is cut to the row and size caps and says so', () => {
    const many = { DVTrip: Array.from({ length: PABT_ROWS_MAX + 50 }, (_, n) => ({ public_route: String(100 + n % 900), header: 'H'.repeat(70),
      sched_dep_time: '11/29/2026 03:35:00 AM', lanegate: String(n % 90), departurestatus: 'in 4 mins' })) };
    const parsed = pabtGateRows(encode(JSON.stringify(many)))!;
    expect(parsed.truncated).toBe(true);
    expect(parsed.total).toBe(PABT_ROWS_MAX + 50);
    expect(parsed.rows).toHaveLength(3_000);
    expect(new TextEncoder().encode(JSON.stringify(parsed.rows)).length).toBeLessThan(PABT_BYTES_MAX);
  });
  it('asks Port Authority every 90 seconds, before the live gates would ask by route, on top of the rotation, once per poll, and saves its rows', async () => {
    const h = harness(300);
    h.answers.getBusDV = call => Response.json(call.fields.stop === 'PABT' ? board : { DVTrip: [] });
    const pabtAt: number[] = [];
    for (let offset = 0; offset < HOUR; offset += 30_000) {
      h.time(NOW + offset);
      const start = h.calls.length; result(await h.run());
      const asks = h.calls.slice(start).filter(c => c.method === 'getBusDV' && c.fields.stop === 'PABT');
      expect(asks.length).toBeLessThanOrEqual(1);
      if (asks.length) pabtAt.push(NOW + offset);
    }
    const gaps = pabtAt.slice(1).map((t, n) => t - pabtAt[n]!);
    expect(new Set(gaps)).toEqual(new Set([90_000]));
    // A slow answer (12 seconds) and the next alarm still leave the board fresh enough that no route is asked by itself.
    expect(90_000 + 12_000).toBeLessThan(BOARD_COVERS_MS);
    expect(h.pabt!.rows[0]).toEqual(expect.objectContaining({ route: '166', gate: '80' }));
    expect(JSON.stringify(h.pabt)).not.toContain('9999');
    expect(JSON.stringify(h.state)).not.toContain('CRESSKILL');
  });
  it('counts the size cap in UTF-8 bytes, so accented text cannot push the saved board past it (Codex, Greptile on #339)', () => {
    const many = { DVTrip: Array.from({ length: PABT_ROWS_MAX }, (_, n) => ({ public_route: String(100 + n % 900), header: '雪'.repeat(75),
      sched_dep_time: '11/29/2026 03:35:00 AM', lanegate: String(n % 90), departurestatus: '終'.repeat(75) })) };
    const parsed = pabtGateRows(encode(JSON.stringify(many)))!;
    expect(parsed.truncated).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(parsed.rows)).length).toBeLessThanOrEqual(PABT_BYTES_MAX);
  });
  it('sends a due Port Authority board before the rotating boards (Codex, Greptile on #339)', async () => {
    const h = harness(300);
    result(await h.run());
    h.time(NOW + PABT_GATE_MS);
    const start = h.calls.length; result(await h.run());
    const boards = h.calls.slice(start).filter(c => c.method === 'getBusDV').map(c => c.fields.stop);
    expect(boards.length).toBeGreaterThan(1);
    expect(boards[0]).toBe('PABT');
    expect(boards.filter(stop => stop === 'PABT')).toHaveLength(1);
  });
  it('a Port Authority board that never started is asked again on the next poll (Codex, Greptile on #339)', async () => {
    const h = harness(300);
    result(await h.run());
    h.time(NOW + PABT_GATE_MS);
    const vehicles = h.answers.getVehicleLocations!;
    h.answers.getVehicleLocations = call => { h.time(NOW + PABT_GATE_MS + 12_000); return vehicles(call); };
    const r = result(await h.run());
    expect(entries(r)).toContainEqual(expect.objectContaining({ method: 'getBusDV', stop: 'PABT', status: 'timed-out' }));
    expect(h.state.pabtAskedAt).toBeUndefined();
    h.answers.getVehicleLocations = vehicles;
    h.time(NOW + PABT_GATE_MS + 30_000);
    const start = h.calls.length; result(await h.run());
    expect(h.calls.slice(start).filter(c => c.method === 'getBusDV')[0]?.fields.stop).toBe('PABT');
  });
  it('a poll refused at the request ceiling does not push back the next Port Authority board', async () => {
    const h = harness(); h.state.budget.hours[Math.floor(NOW / HOUR)] = BUSDV_REQUEST_LIMIT - 2;
    expect(await h.run()).toBe('request-ceiling');
    expect(h.state.pabtAskedAt).toBeUndefined();
  });
  it('a failed Port Authority answer keeps the last good board', async () => {
    const h = harness(300);
    h.answers.getBusDV = call => Response.json(call.fields.stop === 'PABT' ? board : { DVTrip: [] });
    result(await h.run()); const first = h.pabt!;
    h.answers.getBusDV = () => new Response('down', { status: 503 });
    h.time(NOW + PABT_GATE_MS); result(await h.run());
    expect(h.pabt).toEqual(first);
  });
});

it('parses BUS and the PABT board once and keeps their original text and derived evidence', async () => {
  const h = harness(0);
  const vehicle = '[{"VehicleID":"7777","VehicleRoute":"165","VehicleLat":40.5,"VehicleLong":-74.1}]';
  const board = '{"DVTrip":[{"public_route":"165","sched_dep_time":"11/26/2026 12:01:00 PM","timing_point_id":"NWYKPABT","internal_trip_number":"701","lanegate":"222","vehicle_id":"7777"}]}';
  h.answers.getVehicleLocations = call => new Response(call.fields.mode === 'BUS' ? '\ufeff' + vehicle : '[]');
  h.answers.getBusDV = () => new Response('\ufeff' + board);
  const stats = vi.fn(), collector = new BusDvArchive(h.state, h.credentials, h.fetchImpl, () => NOW, undefined, true, stats);
  const plan = collector.prepare(NOW) as BusDvPlan;
  const parse = vi.spyOn(JSON, 'parse');
  const captured = await collector.collect(plan);
  const inputs = parse.mock.calls.map(([text]) => text);
  parse.mockRestore();

  expect(inputs.filter(text => text === vehicle)).toHaveLength(1);
  expect(inputs.filter(text => text === board)).toHaveLength(1);
  expect(entries(captured)).toEqual(expect.arrayContaining([
    expect.objectContaining({ method: 'getVehicleLocations', mode: 'BUS', text: '\ufeff' + vehicle }),
    expect.objectContaining({ method: 'getBusDV', stop: 'PABT', text: '\ufeff' + board }),
  ]));
  expect(stats).toHaveBeenCalledWith(JSON.parse(vehicle), NOW);
  expect(collector.pabtBoard?.rows).toMatchObject([{ route: '165', gate: '222' }]);
  expect(captured.responses.find(response => response.feed === 'busdv-poll')?.boardSightings).toMatchObject([{ route: '165', bus: '7777' }]);
});

it('paces a small backward clock correction from the new wall time without resetting request debits', async () => {
  const h = harness();
  await h.run();
  const before = { ...h.state.budget.hours };
  const corrected = NOW - 6000;
  h.time(corrected);
  expect(await h.run()).toBeUndefined();
  expect(h.state.budget.hours).toEqual(before);
  // The next half minute at least 10 seconds after the corrected time.
  h.time(nextPollAt(corrected) - 1);
  expect(await h.run()).toBeUndefined();
  h.time(NOW + HISTORY_INTERVAL_MS);
  expect(result(await h.run()).failures).toEqual([]);
  expect(Object.values(h.state.budget.hours).reduce((a, b) => a + b, 0)).toBeGreaterThan(Object.values(before).reduce((a, b) => a + b, 0));
});
