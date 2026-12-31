import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { liveDataset, NOW } from '../helpers/liveBus';
const ds = structuredClone(liveDataset); ds.meta.feedVersion = 'abcdef123456'; ds.meta.source = 'NJ Transit GTFS BUS G2';
const text = JSON.stringify(ds), context = ds.meta.feedVersion + ':' + createHash('sha256').update(text).digest('hex');
// The reviewed list of feeds saved in packs.
const PACKS = (JSON.parse(readFileSync(new URL('../../worker/wrangler.jsonc', import.meta.url), 'utf8')) as { vars: { RAW_PACKS: string } }).vars.RAW_PACKS;
const entry = new URL('../../scripts/deploy-live-worker.mjs', import.meta.url).href;
const identityModule = new URL('../../scripts/worker-content-identity.mjs', import.meta.url).href;
const continuityModule = new URL('../../scripts/enabled-continuity.mjs', import.meta.url).href;
function deployment(scenario: string) {
  return spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    import fs from 'node:fs'; import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module'; import { join } from 'node:path';
    const scenario = ${JSON.stringify(scenario)}, text = ${JSON.stringify(text)}, context = ${JSON.stringify(context)}, start = ${NOW};
    const oldVersion = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', newVersion = 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee';
    let uploaded = 0, temporary, clock = start, receipt, acknowledgedAt; const actorReads=[];
    Date.now = () => clock;
    const originalRead = fs.readFileSync;
    fs.readFileSync = (path, ...args) => String(path).includes('generated/corridor') ? (scenario === 'local-context-change' ? JSON.stringify({...JSON.parse(text), meta:{...JSON.parse(text).meta,builtAt:'changed'}}) : text)
      : String(path).includes('generated/preservation') ? JSON.stringify(receipt)
      // The live Worker has the backup on but the file leaves it out: the deploy must refuse instead of turning it off unseen.
      : scenario === 'overflow-live-on' && String(path).includes('wrangler.jsonc') ? String(originalRead(path, ...args)).replace(', "RAW_OVERFLOW": "enabled"', '')
      // The same for a feed whose answers are packed.
      : scenario === 'packs-live-on' && String(path).includes('wrangler.jsonc') ? String(originalRead(path, ...args)).replace(/, "RAW_PACKS": "[^"]*"/, '')
      // Without the backup timer a deploy would remove it, so the deploy must refuse.
      : scenario === 'no-timer' && String(path).includes('wrangler.jsonc') ? String(originalRead(path, ...args)).replace('"crons": ["*/5 * * * *"]', '"crons": []') : originalRead(path, ...args);
    cp.spawnSync = (exe, args) => {
      assert.equal(exe, process.execPath); assert.ok(args.includes('HISTORY_COLLECTION:enabled')); assert.ok(!args.includes('HISTORY_COLLECTION:disabled')); assert.ok(!args.includes('--secrets-file')); assert.equal(args[args.indexOf('--durable-objects-code-update-mode')+1], 'deferred 300s');
      uploaded++; clock += scenario === 'slow-ack' ? 45000 : 10000; acknowledgedAt = clock;
      const out = args[args.indexOf('--outdir') + 1]; temporary = out.slice(0, -'/uploaded'.length);
      fs.mkdirSync(out, {recursive:true}); fs.writeFileSync(join(out, 'index.js'), 'export default {}'); return {status:0};
    };
    syncBuiltinESMExports();
    const timeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => { if (ms === 5000) { clock += ms; return timeout(fn, 0, ...args); } return timeout(fn, ms, ...args); };
    function collection() {
      const progress = uploaded && scenario !== 'no-native-progress' ? Math.max(1, Math.floor((clock - acknowledgedAt) / 30000) + 1) : 0;
      const boundary = acknowledgedAt + 300000;
      const late = progress && clock > boundary + (scenario === 'late-valid' ? 70000 : 30000);
      const early = progress ? Math.min(clock - 1000, boundary - 1) : start - 1000;
      const attempt = scenario === 'old-actor-late-receipt' && progress ? Math.min(clock - 1000, boundary - 1) : late && scenario !== 'early-only' ? clock - 1000 : early;
      const success = scenario === 'old-actor-late-receipt' && progress ? clock - 500 : attempt + (progress ? 500 : 0);
      const archiveSuccess = scenario === 'old-actor-late-receipt' && progress ? clock - 100 : attempt + (progress ? 700 : 500);
      return {enabled:scenario !== 'disabled',error:false,stale:false,reason:'collecting',scheduleVersion:'abcdef123456',scheduleContextStored:true,
        alarmAt:clock+30000,effectiveIntervalMs:30000,lastSuccessAt:success,lastAttemptAt:attempt,completedAttempt:attempt,
        observations:100+progress,batches:20+progress,bytes:1000,reservedWrites:scenario==='quota'?74999:100+progress*12,databaseBytes:2000,pendingInterruptionCount:progress,
        byteLimit:250000000,databaseByteLimit:500000000,dailyWriteReservationLimit:75000,budgetDay:'2026-11-04',
        archive:{configured:true,reason:'ready',failures:0,verifiedObjects:uploaded&&scenario==='archive-regression'?20:21+progress,lastSuccessAt:archiveSuccess,
          reservedBytes:5000+progress*500,classAReserved32Days:30,classBReserved32Days:30,sqlWriteBudgetRemaining:74000,oldestUnarchivedAt:null,backlogAgeMs:0,
          byteLimit:uploaded&&scenario==='guard-1tb'?1000000000000:uploaded&&scenario==='guard-20'?20000000000:9000000000,classALimit32Days:800000,classBLimit32Days:8000000}};
    }
    const calls=[];
    globalThis.fetch=async(input, options={})=>{
      const url=new URL(input); calls.push(url.pathname); assert.equal(options.redirect,'error');
      assert.ok(!options.method || options.method==='GET');
      if(url.hostname==='dale-live.synthetic.workers.dev'){
        if(url.pathname==='/health')return Response.json({feedVersion:'abcdef123456'});
        if(url.pathname==='/v1/schedule')return new Response(uploaded&&scenario==='served-context-change'?text+' ':text);
        if(url.pathname==='/v1/collection'){if(uploaded)actorReads.push(clock);return Response.json({collection:collection()});}
        throw Error('FORBIDDEN_PUBLIC_ENDPOINT');
      }
      assert.equal(url.origin,'https://api.cloudflare.com'); assert.equal(options.headers.Authorization,'Bearer PRIVATE_SENTINEL_TOKEN');
      const path=url.pathname.split('/dale-live')[1], id=uploaded?newVersion:oldVersion;
      const bindings=[...(uploaded?[{name:'ROUTING_GATE',type:'durable_object_namespace',namespace_id:'routing-test'}]:[]),{name:'FEED',type:'durable_object_namespace',namespace_id:uploaded&&scenario==='namespace-change'?'changed':'retained'},
        {name:'HISTORY_ARCHIVE',type:'r2_bucket',bucket_name:'dale-history'},{name:'NJT_API_USERNAME',type:'secret_text'},{name:'NJT_API_PASSWORD',type:'secret_text'},
        {name:'HISTORY_COLLECTION',type:'plain_text',text:'enabled'},...((uploaded&&scenario!=='read-limit-missing')||scenario==='read-limit-raised'?[{name:'PUBLIC_READS',type:'ratelimit',namespace_id:'1001',simple:{limit:scenario==='read-limit-mismatch'?3:uploaded?300:120,period:60}}]:[]),...((uploaded&&scenario!=='chargers-missing')||scenario==='chargers-whole-before'?[{name:'CHARGERS',type:'service',service:'dale-drive',...(scenario.startsWith('chargers-whole')?{}:{entrypoint:'NearbyChargers'})}]:[]),...(uploaded?[{name:'RAW_PACKS',type:'plain_text',text:scenario==='packs-on'?'busdv-poll':${JSON.stringify(PACKS)}},{name:'LIVE_GATES',type:'plain_text',text:scenario==='gates-mismatch'?'off':'enabled'},{name:'EARLIER_BUSES',type:'plain_text',text:scenario==='earlier-mismatch'?'off':'public'},{name:'TRANSIT_TROUBLE',type:'plain_text',text:scenario==='trouble-mismatch'?'off':'on'},{name:'SECOND_FEED_GPS',type:'plain_text',text:scenario==='second-feed-mismatch'?'off':'on'},{name:'ARRIVAL_CONFIDENCE',type:'plain_text',text:scenario==='confidence-off'?'off':'public'}]:[]),...((uploaded&&scenario!=='raw-off')||scenario==='raw-already-on'?[{name:'RAW_ARCHIVE',type:'plain_text',text:'enabled'},{name:'RAIL_GTFSRT_RAW',type:'plain_text',text:'enabled'},{name:'RAILDATA_RAW',type:'plain_text',text:'enabled'},{name:'BUSDV_RAW',type:'plain_text',text:'enabled'},{name:'TRAFFIC_RAW',type:'plain_text',text:'enabled'},{name:'WEATHER_RAW',type:'plain_text',text:'enabled'},{name:'RAW_OVERFLOW',type:'plain_text',text:scenario==='overflow-mismatch'?'off':'enabled'}]:[]),...(scenario==='raw-before-bad'&&!uploaded?[{name:'RAW_ARCHIVE',type:'plain_text',text:'disabled'}]:[]),...(scenario==='overflow-live-on'&&!uploaded?[{name:'RAW_OVERFLOW',type:'plain_text',text:'enabled'}]:[]),...(['packs-live-on','packs-widened'].includes(scenario)&&!uploaded?[{name:'RAW_PACKS',type:'plain_text',text:${JSON.stringify(PACKS.replace(',busdv-poll', ''))}}]:[])];
      let result;
      if(path==='/deployments')result={deployments:[{versions:[{version_id:id,percentage:100}]}]};
      else if(path==='/versions')result={items:[{id}]};
      else if(path.startsWith('/versions/'))result={id,resources:{script:{etag:id},script_runtime:{compatibility_date:'2026-11-06',compatibility_flags:uploaded?['nodejs_compat','enable_request_signal']:['nodejs_compat'],migration_tag:uploaded?'v2':'v1'}}};
      else if(path==='/settings')result={bindings};
      else if(path==='/content/v2'){
        const form=new FormData();form.set('index.js',new Blob(['export default {}'],{type:'application/javascript+module'}),'index.js');
        const response=new Response(form);response.headers.set('cf-entrypoint','index.js');return response;
      }else throw Error('FORBIDDEN_CLOUDFLARE_ENDPOINT');
      return Response.json({success:true,result});
    };
    const {readActiveWorkerIdentity}=await import(${JSON.stringify(identityModule)});
    const {enabledCheckpoint}=await import(${JSON.stringify(continuityModule)});
    // Build a valid dated receipt independently of the deliberately failing scenario.
    const c=collection(); c.enabled=true;c.reservedWrites=100;
    receipt={v:1,context,identity:await readActiveWorkerIdentity(process.env),checkpoint:enabledCheckpoint(c,'abcdef123456',clock)};
    if(scenario==='wrong-version')process.env.HISTORY_EXPECTED_WORKER_VERSION=newVersion;
    await import(${JSON.stringify(entry)});
    if(temporary)assert.equal(fs.existsSync(temporary),false);
    if(['ok','slow-ack','late-valid','read-limit-raised'].includes(scenario)){assert.ok(clock > acknowledgedAt + 300000, 'EARLY_OLD_ACTOR_SUCCESS');assert.ok(actorReads.length>0&&actorReads.every(at=>at>acknowledgedAt+300000));}
    assert.equal(uploaded,['wrong-version','local-context-change','disabled','quota','raw-before-bad','overflow-live-on','packs-live-on','no-timer','chargers-whole-before'].includes(scenario)?0:1);
    assert.ok(!calls.some(p=>/authenticate|getGTFS|VehiclePositions|TripUpdates|v1\\/status|v1\\/live/.test(p)));
  `], { env: { NODE_NO_WARNINGS: '1', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', GITHUB_REPOSITORY: 'jwchr/dale', GITHUB_SHA: 'a'.repeat(40),
    HISTORY_COLLECTION_MODE: 'preserve-enabled', HISTORY_CANONICAL_CONTEXT: context, HISTORY_EXPECTED_WORKER_VERSION: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    CLOUDFLARE_API_TOKEN: 'PRIVATE_SENTINEL_TOKEN', CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), DALE_WORKER_URL: 'https://dale-live.synthetic.workers.dev', NJT_API_USERNAME: 'PRIVATE_SENTINEL_USER', NJT_API_PASSWORD: 'PRIVATE_SENTINEL_PASSWORD' }, encoding: 'utf8', timeout: 10000 });
}
it.each(['ok', 'slow-ack', 'late-valid', 'raw-already-on', 'guard-1tb', 'packs-widened', 'read-limit-raised'])('actual native preservation waits beyond the acknowledged transition before proving native/archive progress: %s', scenario => {
  const r = deployment(scenario); expect(r.error).toBeUndefined(); expect(r.status, r.stderr).toBe(0);
  const proofLine = r.stdout.split('\n').find(line => line.startsWith('Post-deferral proof:'))!;
  const proof = Object.fromEntries([...proofLine.matchAll(/(\w+)=(\d+)/g)].map(m => [m[1]!, Number(m[2])]));
  expect(proof.acknowledgedAt).toBe(NOW + (scenario === 'slow-ack' ? 45000 : 10000));
  expect(proof.boundaryAt! - proof.acknowledgedAt!).toBe(300000);
  expect(proof.nativeAttemptAt).toBeGreaterThan(proof.boundaryAt!);
  expect(proof.archiveSuccessAt).toBeGreaterThan(proof.boundaryAt!);
  if (scenario === 'late-valid') expect(proof.nativeAttemptAt).toBeGreaterThan(proof.boundaryAt! + 70000);
  expect(r.stdout).toContain('Existing enabled collector preserved'); expect(r.stdout).toContain('not proof of zero interruption');
  expect(r.stdout + r.stderr).not.toMatch(/PRIVATE_SENTINEL|FORBIDDEN|AssertionError/);
});
it.each(['no-timer', 'wrong-version', 'local-context-change', 'disabled', 'quota', 'served-context-change', 'archive-regression', 'namespace-change', 'no-native-progress', 'early-only', 'old-actor-late-receipt', 'raw-off', 'raw-before-bad', 'overflow-mismatch', 'packs-on', 'overflow-live-on', 'packs-live-on', 'guard-20','gates-mismatch','earlier-mismatch','trouble-mismatch','second-feed-mismatch', 'read-limit-missing', 'read-limit-mismatch', 'chargers-missing', 'chargers-whole-before', 'chargers-whole-after'])('actual native preservation refuses %s without any stop/activation/automatic rollback or secret leak', scenario => {
  const r = deployment(scenario); expect(r.error).toBeUndefined(); expect(r.status).toBe(1);
  if (scenario === 'overflow-mismatch' || scenario === 'packs-on') expect(r.stderr).toContain('uploaded-raw-switch-invalid');
  // Live overflow on while the file leaves it out: refuse before any upload (CodeRabbit, #473).
  if (['overflow-live-on', 'packs-live-on', 'no-timer', 'chargers-whole-before'].includes(scenario)) expect(r.stderr).toContain('worker-existing-configuration-mismatch');
  if (scenario === 'chargers-missing' || scenario === 'chargers-whole-after') expect(r.stderr).toContain('worker-upload-bindings-mismatch');
  expect(r.stdout).not.toContain('Existing enabled collector preserved');
  expect(r.stdout + r.stderr).not.toMatch(/PRIVATE_SENTINEL|FORBIDDEN|AssertionError|https:/);
});
