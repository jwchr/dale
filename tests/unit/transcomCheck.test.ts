import { gzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
// @ts-expect-error plain Node script without types
import { runTranscomCheck } from '../../scripts/check-transcom.mjs';

const env = { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', GITHUB_REPOSITORY: 'jwchr/dale', TRANSCOM_USERNAME: 'made-up-user', TRANSCOM_PASSWORD: 'made-up-password' };
const TOKEN = 'made-up-token';
const soon = (minutes = 1) => new Date(Date.now() - minutes * 60_000).toISOString();
const packed = (value: unknown) => new Response(gzipSync(JSON.stringify(value)));
const links = { 'ns:getDataResponse': { return: { dataResponse: { links: { link: [
  { ID: 11, Name: 'I-80 East from Exit 60 to Exit 64', Length: 5 },
  { ID: 12, Name: 'I-95 North at the bridge\n::error::made up', Length: 4 },
  { ID: 13, Name: 'Long Island Expressway', RoadName: 'Made-up::Turnpike', Length: 9 },
] } } } } };
const times = () => ({ 'ns:getDataResponse': { return: { dataResponse: { linkConditions: { StatusId: 0, linkCondition: [
  { ID: 11, Speed: 87, TravelTime: 101, asOf: soon() }, { ID: 12, Speed: 53, TravelTime: 250, asOf: soon(40) }, { ID: 13, Speed: 50, TravelTime: 506, asOf: soon() },
] } } } } });

async function run({ token = () => Response.json({ StatusCode: 200, Entity: { Token: TOKEN } }), master = () => packed(links), condition = () => packed(times()), using = env as Record<string, string | undefined> } = {}) {
  const lines: string[] = [];
  const fetchImpl = vi.fn(async (url: string, _options?: RequestInit) => url.includes('/token/') ? token() : url.includes('LINK_MASTER') ? master() : condition());
  const code = await runTranscomCheck(using, fetchImpl, (line: string) => lines.push(line));
  const text = lines.join('\n');
  for (const secret of [TOKEN, 'made-up-user', 'made-up-password', 'token=']) expect(text).not.toContain(secret);
  return { code, lines, text, fetchImpl };
}

describe('the TRANSCOM check', () => {
  it('lists the links on the way, says which are live, and logs no speed', async () => {
    const { code, lines, text, fetchImpl } = await run();
    expect(code).toBe(0);
    expect(lines).toContain('Road links: 3. With a time from the last 15 minutes: 2.');
    expect(lines).toContain('Links that name a road on the way: 2');
    expect(lines.slice(lines.indexOf('Roads: 2'), lines.indexOf('Roads: 2') + 3)).toEqual(['Roads: 2', 'Made-up Turnpike: 1 live of 1', 'no name: 1 live of 2']);
    expect(lines).toContain('live  11  I-80 East from Exit 60 to Exit 64');
    expect(lines.find(line => line.includes('  12  '))).toBe('no time  12  I-95 North at the bridge error made up');
    expect(text).not.toMatch(/Long Island|\b87\b|\b101\b/);
    expect(lines.every(line => !line.includes('::') && !line.includes('\n'))).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    for (const [url, options] of fetchImpl.mock.calls) {
      expect(url).toMatch(/^https:\/\/de\.infosensedigital\.com\/ISGDE\//);
      expect(options).toMatchObject({ redirect: 'error' });
    }
  });
  it('reads a feed that fetch already unpacked', async () => {
    expect((await run({ master: () => Response.json(links) })).code).toBe(0);
  });
  it.each([
    ['access-denied', { token: () => new Response(TOKEN, { status: 401 }) }],
    ['access-denied', { token: () => Response.json({ StatusCode: 401, Message: 'made-up-user', Entity: null }) }],
    ['rate-limited', { master: () => new Response('', { status: 429 }) }],
    ['http-error', { condition: () => new Response(TOKEN, { status: 500 }) }],
    ['unexpected-response', { condition: () => new Response(`not JSON ${TOKEN}`) }],
    ['unexpected-response', { master: () => packed({ links: [] }) }],
    ['unexpected-response', { token: () => Response.json({ StatusCode: 200, Entity: {} }) }],
    ['too-large', { token: () => new Response('x'.repeat(20_000)) }],
    ['network-error', { master: () => { throw new Error(`could not reach ?token=${TOKEN}`); } }],
  ])('stops with %s and gives nothing away', async (reason, answers) => {
    const { code, lines } = await run(answers);
    expect(code).toBe(1);
    expect(lines.at(-1)).toBe(`Stopped: ${reason}`);
  });
  it('names the fields of an answer laid out another way, never their values', async () => {
    const { text, code } = await run({ master: () => packed({ roads: [{ code: TOKEN, 'a::b': 'made-up-user' }] }) });
    expect(code).toBe(1);
    expect(text).toContain('Its fields: (roads [(code, a b)])');
  });
  it('sends nothing without both values, or away from main', async () => {
    for (const using of [{ ...env, TRANSCOM_PASSWORD: '' }, { ...env, TRANSCOM_USERNAME: undefined }, { ...env, GITHUB_REF: 'refs/heads/other' }, { ...env, GITHUB_EVENT_NAME: 'pull_request' }]) {
      const { code, fetchImpl } = await run({ using });
      expect(code).toBe(2);
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });
});
