import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { isAuthorizedTrigger, queueEmailApproval } from './worker.js';

test('POST is fail-closed without configured trigger secret', async () => {
  const request = new Request('https://worker.example/', { method: 'POST' });
  assert.equal(isAuthorizedTrigger(request, {}), false);
  const response = await worker.fetch(request, {});
  assert.equal(response.status, 401);
});

test('trigger requires the exact bearer token', () => {
  const env = { MI_TRIGGER_TOKEN: 'expected' };
  assert.equal(isAuthorizedTrigger(new Request('https://x/', { headers: { Authorization: 'Bearer wrong' } }), env), false);
  assert.equal(isAuthorizedTrigger(new Request('https://x/', { headers: { Authorization: 'Bearer expected' } }), env), true);
});

test('outbound becomes PENDING_APPROVAL and never calls Resend', async () => {
  const original = globalThis.fetch;
  let url;
  let payload;
  globalThis.fetch = async (target, options) => {
    url = String(target);
    payload = JSON.parse(options.body);
    return new Response('{}', { status: 201 });
  };
  try {
    await queueEmailApproval(ENV, { to: 'test@example.com', subject: 'test', html: '<p>x</p>' });
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(url, 'https://office.feiginelectric.tech/api/market-intelligence/outbound-approvals');
  assert.doesNotMatch(url, /resend/i);
  assert.equal(payload.state, 'PENDING_APPROVAL');
});

const ORIGIN = 'https://office.feiginelectric.tech';
const ENV = { FEIGIN_MI_API_ORIGIN: ORIGIN, MI_TRIGGER_TOKEN: 'fixture-trigger', MISSION_CONTROL_API_KEY:'fixture-api', ANTHROPIC_KEY:'fixture-provider' };
const SOURCE_BODY = 'A source article contains independently retrieved evidence about power quality at an industrial plant. '.repeat(3);
function stubFetch({sourceFailures=0, providerBody={content:[{text:'[]'}]}, existingFails=false, briefFails=false, saveFails=false, queueFails=false}={}) {
  const calls = [];
  let sources = 0;
  const fetchImpl = async (target, options={}) => {
    const url = String(target);
    const method = options.method || 'GET';
    calls.push({url,method,headers: options.headers || {},redirect:options.redirect,body:options.body});
    if (url.startsWith(ORIGIN + '/')) {
      if (url.includes('/outbound-approvals')) return Response.json({}, {status:queueFails?503:201});
      if (url.includes('/signals?')) return Response.json([], {status:existingFails?503:200});
      if (url.endsWith('/signals') && method==='POST') return Response.json({title:'fixture',priority:'P3'}, {status:saveFails?503:201});
      if (url.endsWith('/api/briefing')) return Response.json({date:'2026-12-30',priorities:[]}, {status:briefFails?503:200});
      return new Response('bad internal path',{status:404});
    }
    if (url === 'https://api.anthropic.com/v1/messages') return Response.json(providerBody);
    if (url.includes('railway.app') || url.includes('resend')) return new Response('forbidden fixture',{status:503});
    const r = new Response(SOURCE_BODY,{status:++sources<=sourceFailures?503:200,headers:{'content-type':'text/plain'}});
    Object.defineProperty(r,'url',{value:url});
    return r;
  };
  return {calls,fetchImpl};
}
async function run(env=ENV, settings={}) {
  const old=globalThis.fetch;
  const f=stubFetch(settings);
  globalThis.fetch=f.fetchImpl;
  try {
    const response=await worker.fetch(new Request('https://worker.example/',{method:'POST',headers:{Authorization:'Bearer fixture-trigger'}}),env);
    const body=await response.json();
    return {response,body,calls:f.calls};
  } finally {globalThis.fetch=old;}
}
test('missing origin prevents an authorized trigger from making any external request',async()=>{
  const {response,body,calls}=await run({...ENV,FEIGIN_MI_API_ORIGIN:undefined});
  assert.equal(response.status,503); assert.equal(body.status,'UNAVAILABLE'); assert.equal(calls.length,0);
});
test('unapproved destination cannot receive the API bearer or approval',async()=>{
  const original=globalThis.fetch; let calls=0;
  globalThis.fetch=async()=>{calls++;return Response.json({}, {status:201});};
  try {
    for(const origin of ['https://legacy.up.railway.app','http://office.feiginelectric.tech','https://office.feiginelectric.tech.attacker.example','https://office.feiginelectric.tech/path','https://u:pass@office.feiginelectric.tech','https://office.feiginelectric.tech?x=1']) {
      await assert.rejects(queueEmailApproval({...ENV,FEIGIN_MI_API_ORIGIN:origin},{to:'fixture@example.invalid',subject:'test',html:'fixture'}));
    }
    await assert.rejects(queueEmailApproval({...ENV,MISSION_CONTROL_API_KEY:undefined},{to:'fixture@example.invalid',subject:'test',html:'fixture'}));
    assert.equal(calls,0);
  } finally {globalThis.fetch=original;}
});
test('all seven public sources retrieved and a qualified empty model result is COMPLETE / NO_NEW_SIGNALS',async()=>{
  const {response,body,calls}=await run();
  assert.equal(response.status,202); assert.equal(body.status,'COMPLETE'); assert.equal(body.signal_result,'NO_NEW_SIGNALS');
  assert.equal(body.sources.retrieved,7);assert.equal(body.sources.expected,7);
  const own=calls.filter(c=>c.url.startsWith(ORIGIN+'/'));
  assert.ok(own.length>=3);assert.ok(own.every(c=>c.redirect==='error' && c.headers.Authorization==='Bearer fixture-api'));
  assert.equal(own.filter(c=>c.url.endsWith('/outbound-approvals')).length,1);
  assert.equal(calls.filter(c=>c.url.includes('railway.app')||c.url.includes('resend')).length,0);
});
test('all public sources failed is UNAVAILABLE, not no signals and no model or approval call',async()=>{
  const {response,body,calls}=await run(ENV,{sourceFailures:7});
  assert.equal(response.status,503); assert.equal(body.status,'UNAVAILABLE');assert.equal(body.signal_result,'UNKNOWN');
  assert.equal(body.sources.retrieved,0);assert.equal(body.sources.expected,7);
  assert.equal(calls.filter(c=>c.url==='https://api.anthropic.com/v1/messages'||c.url.endsWith('/outbound-approvals')).length,0);
});
test('one inaccessible public source remains PARTIAL even if the model returned no reports',async()=>{
  const {response,body,calls}=await run(ENV,{sourceFailures:1});
  assert.equal(response.status,207);assert.equal(body.status,'PARTIAL');assert.equal(body.signal_result,'UNKNOWN');
  assert.equal(body.sources.retrieved,6);assert.equal(body.sources.expected,7);
  const item=calls.find(c=>c.url.endsWith('/outbound-approvals'));
  assert.ok(item); assert.match(JSON.parse(item.body).html,/PARTIAL/);
});
test('missing model text never turns into a successful empty scan',async()=>{
  const {response,body,calls}=await run(ENV,{providerBody:{content:[]}});
  assert.equal(response.status,503);assert.equal(body.status,'UNAVAILABLE');assert.equal(body.signal_result,'UNKNOWN');
  assert.equal(calls.filter(c=>c.url.endsWith('/outbound-approvals')).length,0);
});
test('unavailable existing signal list stops before scan or writes',async()=>{
  const {response,body,calls}=await run(ENV,{existingFails:true});
  assert.equal(response.status,503);assert.equal(body.status,'UNAVAILABLE');
  assert.equal(calls.length,1);assert.match(calls[0].url,/\/signals\?/);
});
test('unavailable briefing stops before scan or writes',async()=>{
  const {response,body,calls}=await run(ENV,{briefFails:true});
  assert.equal(response.status,503);assert.equal(body.status,'UNAVAILABLE');
  assert.equal(calls.length,2);assert.match(calls[1].url,/\/api\/briefing$/);
});
test('rejected destination signal write is PARTIAL with a truthful failed count',async()=>{
  const providerBody={content:[{text:JSON.stringify([{title:'PQ fixture signal',summary:'Test',source_id:1,evidence_quote:'A source article contains independently retrieved evidence',signal_track:'problem_first',classification:'problem_klienta'}])}]};
  const {response,body,calls}=await run(ENV,{providerBody,saveFails:true});
  assert.equal(response.status,207);assert.equal(body.status,'PARTIAL');assert.equal(body.signal_result,'UNKNOWN');
  assert.equal(body.signals.accepted,1);assert.equal(body.signals.saved,0);assert.equal(body.signals.failed,1);
  assert.ok(calls.some(c=>c.url===ORIGIN+'/api/market-intelligence/signals'&&c.method==='POST'));
});

test('unattempted public sources are marked not checked, not failed',async()=>{
  const {body}=await run({...ENV,ANTHROPIC_KEY:undefined});
  assert.equal(body.status,'UNAVAILABLE');assert.equal(body.sources.checked,0);assert.equal(body.sources.unavailable,0);
  assert.equal(body.sources.not_checked,7);
});
test('rejected unsupported model candidate leaves a PARTIAL scan instead of NO_NEW_SIGNALS',async()=>{
  const providerBody={content:[{text:'[{"title":"Unsupported","source_id":99}]'}]};
  const {response,body}=await run(ENV,{providerBody});
  assert.equal(response.status,207);assert.equal(body.signals.rejected,1);assert.equal(body.signal_result,'UNKNOWN');
});
test('a provider response truncated by max_tokens cannot be reported as a complete empty scan',async()=>{
  const {response,body}=await run(ENV,{providerBody:{stop_reason:'max_tokens',content:[{text:'[]'}]}});
  assert.equal(response.status,503);assert.equal(body.status,'UNAVAILABLE');assert.equal(body.signal_result,'UNKNOWN');
});
test('failed approval acknowledgement is uncertain, leaves a PARTIAL receipt, and is not retried',async()=>{
  const {response,body,calls}=await run(ENV,{queueFails:true});
  assert.equal(response.status,207);assert.equal(body.approval_state,'UNKNOWN');assert.equal(body.reason,'APPROVAL_ACK_UNVERIFIED');
  assert.equal(calls.filter(c=>c.url.endsWith('/outbound-approvals')).length,1);
});
