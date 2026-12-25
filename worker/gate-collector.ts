import type { Dataset } from '../src/domain/types';
import { localYmd } from '../src/domain/time';
import { authenticateBusDv, loginBlocked, njtRequest, NjtError, recentLogins, safeNjtFailure, type Credentials } from './njt-client';
import { gateCandidates, GATE_MAX_AGE_MS, matchGateRows, rowRoute, newGateDiagnostics, parseDvResponse, type DvRow, type GateDiagnostics, type Posting } from './gates';

interface RouteState { lastAttemptAt?: number; lastSuccessAt?: number; state: 'ready' | 'empty' | 'unavailable' | 'quota-paused'; reason?: string; postings: Posting[]; diagnostics: GateDiagnostics }
/** Gate auth storage keeps the BUSDV2 token and failed-auth cooldown. Postings expire in 180 s and stay in memory.
 * On restart, the Worker rebuilds postings from the saved Port Authority board while it is fresh. */
export interface GateAuthState { token?: { value: string; expiresAt: number }; authAt?: number; authFailures?: number;
  /** Login times in the rolling day, for the same 10-a-day cap as the bus feeds (Neon, #486). */
  authMints?: number[] }
interface GateStorage { get<T>(key: string): Promise<T | undefined>; put(key: string, value: unknown): Promise<void> }
/** Requests reserved durably in one write and spent from memory, so a gate poll costs no storage write per request.
 * One write reserves what this poll still has to ask, at most this many. The Worker restarts every minute or so and
 * a restart loses unspent credit, so a fixed lease of 40 used up the day's 6,500 on requests never sent (Dec 25, 2026). */
const LEASE = 40;
/** Gate work shares the corridor alarm, so one alarm spends at most this long on boards. It ends well before the
 * 15-second halfway position save and the 30-second history poll; routes left over go first next minute (Codex, Greptile #296). */
export const GATE_BUDGET_MS = 10_000;
/** While the whole Port Authority board is this fresh, no route is asked by itself. The board is the same NJ Transit call
 * without a route, and it lists every departure for the next three hours (saved boards of Dec 22, 2026: up to 1,021
 * rows, all with a gate), so a route's own answer for the next hour adds nothing. The alarm checks gates at least once
 * a minute and a gate may be shown for 3 minutes (GATE_MAX_AGE_MS), so the wait ends one alarm minute plus a 5-second
 * request margin before the board's gates expire: a late board never leaves a gap (Codex review #451). The next board
 * is asked well before that (PABT_GATE_MS), so routes ask for themselves only when boards fail. */
export const BOARD_COVERS_MS = GATE_MAX_AGE_MS - 60_000 - 5_000;
/** A request needs at least this much of the budget left to start. */
const MIN_REQUEST_MS = 2_000;
/** A helper of the corridor alarm, never a collector/alarm of its own. */
export class GateCollector {
  private routes: Record<string, RouteState> = {};
  private auth: GateAuthState = {};
  private credit = 0;
  /** When the unspent credit was reserved. The rolling ceiling forgets a reservation after 24 hours, so old credit is dropped. */
  private creditAt = 0;
  private pending?: Promise<void>;
  /** When the newest whole Port Authority board with rows on it arrived. */
  private boardAt?: number;
  private readonly pabtRoutes: string[];
  constructor(private ds: Dataset, private storage: GateStorage, private env: Credentials & { LIVE_GATES?: string },
    private reserve: (count: number, now: number) => Promise<boolean>, private fetchImpl: typeof fetch, private clock: () => number,
    private spare: () => boolean = () => true) {
    const terminals = new Set(ds.stops.filter(stop => stop.terminal === 'PABT').map(stop => stop.id));
    const routes = new Map(ds.routes.map(route => [route.id, route.shortName]));
    this.pabtRoutes = [...new Set(ds.patterns.filter(pattern => pattern.stopIds.some(id => terminals.has(id)))
      .map(pattern => routes.get(pattern.routeId)).filter((route): route is string => !!route))].sort();
  }
  async load() {
    const saved = await this.storage.get<GateAuthState>('gates-v1');
    if (saved) {
      // Legacy saves kept the attempt time even when renewal failed with an older token still stored.
      // A legacy save with no token may be a refused token, not a failed login, so it keeps the old
      // one-hour wait (CodeRabbit, #486).
      const failedLastLogin = saved.authAt !== undefined && !!saved.token && saved.authAt >= saved.token.expiresAt;
      this.auth = { token: saved.token, authAt: saved.authAt, authFailures: saved.authFailures ?? (failedLastLogin ? 1 : 0),
        authMints: Array.isArray(saved.authMints) ? saved.authMints : [] };
    }
  }
  private async saveAuth(state: GateAuthState = this.auth) {
    if (!this.spare()) throw new NjtError('sql-write-budget');
    await this.storage.put('gates-v1', state);
  }
  /** Spend reserved credit; reserve this poll's remaining requests (or just what is needed, near the ceiling) before any network I/O. */
  private async take(count: number, remaining: number, now: number): Promise<boolean> {
    // Credit older than an hour (or from a clock that moved back) is dropped, long before its reservation
    // leaves the 24-hour window, so every request stays counted in the shared ceiling (CodeRabbit #296).
    if (now < this.creditAt || now - this.creditAt >= 3600_000) this.credit = 0;
    if (this.credit < count) {
      const lease = Math.max(count, Math.min(LEASE, remaining));
      if (await this.reserve(lease, now)) this.credit = lease;
      else if (lease > count && await this.reserve(count, now)) this.credit = count;
      else return false;
      this.creditAt = now;
    }
    this.credit -= count;
    return true;
  }
  poll(budgetMs = GATE_BUDGET_MS): Promise<void> {
    if (this.env.LIVE_GATES !== 'enabled') return Promise.resolve();
    return this.pending ??= this.collect(budgetMs).finally(() => { this.pending = undefined; });
  }
  private async collect(budgetMs: number) {
    const startedAt = this.clock(), deadline = startedAt + budgetMs, candidates = gateCandidates(this.ds, startedAt);
    // Least recently tried first, so a slow board never starves the routes after it.
    const tried = (route: string) => this.routes[route]?.lastAttemptAt ?? -Infinity;
    // A route asked less than a minute ago waits; it is left out here so nothing is reserved for it (Neon review #574).
    // A clock that moved backwards also waits (negative difference).
    const waits = (route: string, now: number) => now - tried(route) < 60_000;
    const routes = [...new Set(candidates.filter(c => c.at >= startedAt && c.at < startedAt + 3600_000).map(c => c.route))]
      .filter(route => !waits(route, startedAt))
      .sort((a, b) => tried(a) - tried(b) || (a < b ? -1 : a > b ? 1 : 0));
    for (const [index, route] of routes.entries()) {
      const now = this.clock();
      // A board that arrived while this poll was asking covers the routes that are left too.
      if (this.boardAt !== undefined && now >= this.boardAt && now - this.boardAt < BOARD_COVERS_MS) break;
      // Out of budget (or a clock that moved back): stop, so the alarm is free for positions and history.
      if (now < startedAt || deadline - now < MIN_REQUEST_MS) break;
      if (!candidates.some(c => c.route === route && c.at >= now && c.at < now + 3600_000)) continue;
      if (waits(route, now)) continue;
      const r = this.routes[route] ??= { state: 'unavailable', postings: [], diagnostics: newGateDiagnostics(now) };
      r.lastAttemptAt = now;
      if (r.diagnostics.day !== localYmd(now, 'America/New_York')) r.diagnostics = newGateDiagnostics(now);
      const needsAuth = !this.auth.token || this.auth.token.expiresAt <= now;
      try {
        const authFailures = this.auth.authFailures ?? 0, authMints = recentLogins(this.auth.authMints, now);
        if (needsAuth && loginBlocked(now, this.auth.authAt, authFailures, !this.auth.token, authMints)) throw new NjtError('authentication-cooldown');
        if (!await this.take(needsAuth ? 2 : 1, routes.length - index + Number(needsAuth), now)) throw new NjtError('request-ceiling');
        if (needsAuth) {
          // Save the attempt first, and take the delay in memory only after that write succeeds.
          const attempt = { ...this.auth, authAt: now, authFailures: authFailures + 1, authMints: [...authMints, now] };
          await this.saveAuth(attempt); this.auth = attempt;
          this.auth.token = { value: await authenticateBusDv(this.env, this.fetchImpl, Math.max(1_000, Math.min(15_000, deadline - now))), expiresAt: now + 20 * 3600_000 };
          this.auth.authFailures = 0;
          // Slow authentication must not shorten this route's next board-request interval.
          r.lastAttemptAt = this.clock();
          try { await this.saveAuth(); } catch { /* the token still works from memory; a restart waits out the cooldown */ }
        }
        const left = deadline - this.clock();
        if (left < MIN_REQUEST_MS) { r.lastAttemptAt = undefined; break; }
        const bytes = await njtRequest('getBusDV', { token: this.auth.token!.value, stop: 'PABT', route, direction: '', minutesRequested: '60' }, 256 * 1024, this.fetchImpl, Math.min(15_000, left), 'bus-dv');
        const receivedAt = this.clock(), rows = parseDvResponse(bytes);
        // No overlapping poll can overwrite newer evidence; backwards clocks fail closed too.
        if (receivedAt < now || (r.lastSuccessAt !== undefined && receivedAt < r.lastSuccessAt)) continue;
        const postings = matchGateRows(rows, candidates.filter(c => c.route === route), receivedAt, r.diagnostics);
        r.postings = postings; r.lastSuccessAt = receivedAt; r.state = postings.length ? 'ready' : 'empty'; delete r.reason;
      } catch (error) {
        r.reason = safeNjtFailure(error); r.state = r.reason === 'request-ceiling' ? 'quota-paused' : 'unavailable';
        if (r.reason === 'access-denied' && this.auth.token) {
          // Forget the rejected token durably too, so a restart does not reuse it (Flash review #296).
          this.auth.token = undefined;
          try { await this.saveAuth(); } catch { /* memory is already clear; a restart spends one rejected call at most */ }
        }
      }
    }
  }
  /** Gates from a whole Port Authority board fetched elsewhere. It answers every route with a trip to board, also one
   * it posts no gate for, so the per-route poll waits (BOARD_COVERS_MS) and spends nothing. */
  ingestBoard(rows: DvRow[], receivedAt: number) {
    if (this.env.LIVE_GATES !== 'enabled' || !Number.isFinite(receivedAt)) return;
    const now = this.clock();
    // A board from the future (clock moved back) or older than a gate may be shown is not used.
    if (receivedAt > now || now - receivedAt >= GATE_MAX_AGE_MS) return;
    const byRoute = new Map<string, DvRow[]>();
    // Grouped by variant (165T, 165P), which the board posts under the base number "165".
    for (const row of rows) { const route = rowRoute(row); if (typeof route === 'string' && route.trim()) byRoute.set(route, [...byRoute.get(route) ?? [], row]); }
    // An empty board, or one with no readable route on it (Neon review #574), says nothing, so routes still ask for themselves.
    if (!byRoute.size) return;
    this.boardAt = Math.max(this.boardAt ?? -Infinity, receivedAt);
    const candidates = gateCandidates(this.ds, receivedAt);
    for (const route of new Set(candidates.map(c => c.route))) {
      const routeRows = byRoute.get(route) ?? [], routeCandidates = candidates.filter(c => c.route === route);
      const r = this.routes[route] ??= { state: 'unavailable', postings: [], diagnostics: newGateDiagnostics(receivedAt) };
      // Never replace newer evidence with an older board.
      if (r.lastSuccessAt !== undefined && receivedAt < r.lastSuccessAt) continue;
      if (r.diagnostics.day !== localYmd(receivedAt, 'America/New_York')) r.diagnostics = newGateDiagnostics(receivedAt);
      const postings = matchGateRows(routeRows, routeCandidates, receivedAt, r.diagnostics);
      // A board that matches none of the route's trips never blanks a gate already posted; it still expires by age (Neon review #451).
      if (!postings.length && r.postings.some(p => receivedAt - p.receivedAt < GATE_MAX_AGE_MS)) continue;
      r.postings = postings; r.lastSuccessAt = receivedAt; r.lastAttemptAt = Math.max(r.lastAttemptAt ?? -Infinity, receivedAt);
      r.state = postings.length ? 'ready' : 'empty'; delete r.reason;
    }
  }
  answer() {
    if (this.env.LIVE_GATES !== 'enabled') return { v: 1, available: false };
    const now = this.clock(), day = localYmd(now, 'America/New_York');
    const routes = this.pabtRoutes;
    return { v: 1, schemaVersion: 1, feedVersion: this.ds.meta.feedVersion, generatedAt: now,
      routes: routes.map(route => {
        const r = this.routes[route];
        const stale = r?.lastSuccessAt !== undefined && (now < r.lastSuccessAt || now - r.lastSuccessAt >= GATE_MAX_AGE_MS);
        return { route, state: stale && (r?.state === 'ready' || r?.state === 'empty') ? 'stale' : r?.state ?? 'unavailable', lastSuccessAt: r?.lastSuccessAt, lastAttemptAt: r?.lastAttemptAt };
      }),
      postings: Object.values(this.routes).flatMap(r => r.postings.flatMap(p => {
        const ageMs = now - p.receivedAt;
        if (ageMs < 0 || ageMs >= GATE_MAX_AGE_MS) return [];
        return [{ tripInstanceId: p.tripInstanceId, boardingIndex: p.boardingIndex, gate: p.gate, ...(p.door ? { door: p.door } : {}), source: p.source, ageMs }];
      })),
      diagnostics: Object.fromEntries(routes.map(route => {
        const r = this.routes[route];
        return [route, { ...(r?.diagnostics.day === day ? r.diagnostics : newGateDiagnostics(now)), ...(r?.reason ? { failure: r.reason } : {}) }];
      })),
    };
  }
  health() {
    const answer = this.answer();
    return { enabled: this.env.LIVE_GATES === 'enabled', feedVersion: this.ds.meta.feedVersion, routes: answer.routes, postings: answer.postings?.length ?? 0 };
  }
}
