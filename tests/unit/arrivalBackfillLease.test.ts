import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { parseBackfillLease } from '../../src/domain/backfillLease';
const entry = new URL('../../scripts/arrival-backfill-lease.mjs', import.meta.url).href;
// Each scenario runs the real script against a fake Cloudflare + Worker in a child process (the .ts imports need Node's type stripping).
function run(scenario: string, mode: string, firstDay: string) {
  return spawnSync(process.execPath, ['--input-type=module', '--eval', `
 import assert from 'node:assert/strict';
 const {setArrivalBackfillLease,safeLeaseFailure,LEASE_MS}=await import(${JSON.stringify(entry)});
 const scenario=${JSON.stringify(scenario)},mode=${JSON.stringify(mode)},firstDay=${JSON.stringify(firstDay)},now=1794144000000;
 let patched=0,sent;
 const existing=scenario==='has-lease'||mode==='clear'?[{name:'ARRIVAL_BACKFILL',type:'plain_text',text:'apply:'+(now+1000)}]:[];
 const base=[{name:'EARLIER_BUSES',type:'plain_text',text:scenario==='earlier-off'?'off':'public'},{name:'FEED',type:'durable_object_namespace',namespace_id:'retained'},{name:'HISTORY_ARCHIVE',type:'r2_bucket',bucket_name:'dale-history'},{name:'HISTORY_COLLECTION',type:'plain_text',text:scenario==='collector-off'?'disabled':'enabled'}];
 const env={GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_REF:scenario==='branch'?'refs/heads/other':'refs/heads/main',GITHUB_REPOSITORY:'jwchr/dale',CLOUDFLARE_ACCOUNT_ID:'a'.repeat(32),CLOUDFLARE_API_TOKEN:'private-sentinel',DALE_WORKER_URL:'https://dale-live.synthetic.workers.dev'};
 const fetchImpl=async(input,options={})=>{
  const url=new URL(input);assert.equal(options.redirect,'error');
  if(url.hostname==='dale-live.synthetic.workers.dev'){
   assert.equal(url.pathname,'/v1/collection');assert.equal(options.headers,undefined);
   if(scenario==='health-down')return new Response('down',{status:503});
   return Response.json({collection:{enabled:scenario!=='collector-off',error:false}});
  }
  assert.equal(url.origin,'https://api.cloudflare.com');assert.equal(options.headers.Authorization,'Bearer private-sentinel');
  const path=url.pathname.split('/dale-live')[1];
  if(options.method==='PATCH'){assert.equal(path,'/settings');patched++;sent=JSON.parse(options.body.get('settings')).bindings;return Response.json({success:true,result:{}});}
  assert.notEqual(options.method,'POST','the lease switch must never upload or activate a version');
  const after=sent?[...base,...sent.filter(b=>b.type==='plain_text'&&b.name==='ARRIVAL_BACKFILL'),...(scenario==='drops-binding'?[]:[])]:[...base,...existing];
  const bindings=scenario==='drops-binding'&&sent?after.filter(b=>b.name!=='FEED'):after;
  if(path==='/content/v2'){
   const form=new FormData();form.set('index.js',new Blob([sent&&scenario==='code-change'?'changed':'export default {}'],{type:'application/javascript+module'}),'index.js');
   const response=new Response(form);response.headers.set('cf-entrypoint','index.js');return response;
  }
  const id='v1';
  const result=path==='/deployments'?{deployments:[{versions:[{version_id:id,percentage:100}]}]}:path==='/versions'?{items:[{id}]}:path==='/settings'?{bindings}:path.startsWith('/versions/')?{id,resources:{script:{etag:id},script_runtime:{compatibility_date:'2026-11-06',compatibility_flags:['nodejs_compat'],migration_tag:'v1'}}}:undefined;
  if(!result)throw Error('FORBIDDEN');return Response.json({success:true,result});
 };
 let lease,reason;
 try{lease=await setArrivalBackfillLease(env,mode,{firstDay,fetchImpl,clock:()=>now,sleep:async()=>{}});}catch(error){reason=safeLeaseFailure(error);assert.doesNotMatch(reason,/private-sentinel|FORBIDDEN|https:/);}
 if(sent){
  // Every other binding is sent as inherit, never rewritten.
  assert.deepEqual(sent.filter(b=>b.name!=='ARRIVAL_BACKFILL'),base.map(b=>({name:b.name,type:'inherit'})));
 }
 console.log(JSON.stringify({lease,reason,patched,sent:sent?.find(b=>b.name==='ARRIVAL_BACKFILL')??null,expected:mode==='clear'?null:mode+':'+(now+LEASE_MS[mode])+(firstDay?':'+firstDay:'')}));
`], { encoding: 'utf8', timeout: 10000 });
}
const out = (scenario: string, mode: string, firstDay = '') => {
  const r = run(scenario, mode, firstDay);
  expect(r.error).toBeUndefined();
  expect(r.status, r.stderr).toBe(0);
  expect(r.stdout + r.stderr).not.toContain('private-sentinel');
  return JSON.parse(r.stdout.trim().split('\n').pop()!);
};

it.each(['dry-run', 'apply', 'check'])('%s sets one plain-text lease and inherits every other setting', mode => {
  const o = out('ok', mode);
  expect(o.reason).toBeUndefined();
  expect(o.patched).toBe(1);
  expect(o.lease).toBe(o.expected);
  expect(o.sent).toEqual({ name: 'ARRIVAL_BACKFILL', type: 'plain_text', text: o.expected });
});

it('dry run lasts one day and apply stays under the Worker\'s 48-hour limit', () => {
  const o = out('ok', 'apply');
  expect(Number(o.lease.split(':')[1]) - 1794144000000).toBeLessThan(48 * 3_600_000);
  expect(Number(out('ok', 'dry-run').lease.split(':')[1]) - 1794144000000).toBe(24 * 3_600_000);
});

it('clear removes the lease and sends nothing else new', () => {
  const o = out('ok', 'clear');
  expect(o.reason).toBeUndefined();
  expect(o.lease).toBeNull();
  expect(o.patched).toBe(1);
  expect(o.sent).toBeNull();
});

it.each([
  ['branch', 'apply', 'manual-main-required'],
  ['collector-off', 'apply', 'lease-precondition'],
  ['earlier-off', 'dry-run', 'lease-precondition'],
  ['has-lease', 'apply', 'lease-precondition'],
])('refuses before changing anything: %s %s', (scenario, mode, reason) => {
  const o = out(scenario, mode);
  expect(o.reason).toBe(reason);
  expect(o.patched).toBe(0);
});

it.each([['code-change'], ['drops-binding']])('fails closed when the change touched more than the lease: %s', scenario => {
  const o = out(scenario, 'apply');
  expect(o.reason).toBe('lease-preservation-unverified');
  expect(o.patched).toBe(1);
});

it.each([['collector-off'], ['health-down'], ['earlier-off']])('clear still removes a leftover lease after collection stopped or failed: %s', scenario => {
  const o = out(scenario, 'clear');
  expect(o.reason).toBeUndefined();
  expect(o.lease).toBeNull();
  expect(o.patched).toBe(1);
});

it('rejects an unknown mode without a request', () => {
  const o = out('ok', 'forever');
  expect(o.reason).toBe('configuration-invalid');
  expect(o.patched).toBe(0);
});

it.each(['dry-run', 'apply', 'check'])('%s can start at a later day, in the form the Worker reads', mode => {
  const o = out('ok', mode, '2026-11-20');
  expect(o.reason).toBeUndefined();
  expect(o.lease).toBe(o.expected);
  expect(o.sent.text).toBe(o.expected);
  expect(parseBackfillLease(o.lease)).toEqual({ mode, deadline: Number(o.lease.split(':')[1]), firstDay: '2026-11-20' });
});

it.each([['apply', '2026-11-31'], ['apply', '2026-11-07'], ['dry-run', '20261120'], ['apply', '2026-11-20:x'], ['clear', '2026-11-20']])('refuses a day the Worker would not follow, without a request: %s %s', (mode, day) => {
  const o = out('ok', mode, day);
  expect(o.reason).toBe('configuration-invalid');
  expect(o.patched).toBe(0);
});

it('the workflow passes the day as a value, never as part of the command', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/live-worker.yml', import.meta.url), 'utf8');
  expect(workflow).toContain('node scripts/arrival-backfill-lease.mjs "${MODE#backfill-}" "$FIRST_DAY"');
  expect(workflow).toContain('FIRST_DAY: ${{ inputs.backfill_first_day }}');
  expect(workflow.match(/inputs\.backfill_first_day/g)).toHaveLength(1);
});
