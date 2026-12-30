import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { isAuthorizedTrigger, queueEmailApproval, configurationIssues } from './worker.js';
const ORIGIN='https://office.feiginelectric.tech';
const PROVIDER='https://api.anthropic.com/v1/messages';
const ENV={FEIGIN_MI_API_ORIGIN:ORIGIN,MI_TRIGGER_TOKEN:'fixture-trigger',MISSION_CONTROL_API_KEY:'fixture-api',ANTHROPIC_KEY:'fixture-provider'};
const SOURCE_BODY='A source article contains independently retrieved evidence about power quality at an industrial plant. '.repeat(3);
const goodModel=(items=[])=>({stop_reason:'end_turn',content:[{type:'text',text:JSON.stringify(items)}]});
const evidence={title:'PQ fixture signal',summary:'Test',source_id:1,evidence_quote:'A source article contains independently retrieved evidence',signal_track:'problem_first',classification:'problem_klienta',priority:'P1'};
const req=(token='fixture-trigger')=>new Request('https://worker.example/',{method:'POST',headers:{Authorization:'Bearer '+token}});
function response(body,{status=200,url,redirected=false,json=true}={}) {
 const r=json?Response.json(body,{status}):new Response(body,{status,headers:{'content-type':'text/plain'}});
 Object.defineProperty(r,'url',{value:url});
 Object.defineProperty(r,'redirected',{value:redirected});
 return r;
}
function stubFetch({sourceFailures=0,sourceCrossOrigin=false,providerBody=goodModel(),providerRedirect=false,existingFails=false,briefFails=false,internalRedirect=false,existing=[],brief={date:'2026-12-30',priorities:[]}}={}) {
 const calls=[];let sources=0;
 const fetchImpl=async(target,options={})=>{
  const url=String(target),method=options.method||'GET';
  calls.push({url,method,headers:options.headers||{},redirect:options.redirect,body:options.body});
  if(url.startsWith(ORIGIN+'/')){
   if(method==='POST')return response({}, {status:201,url}); // adversarial acknowledgement if wrongly called
   if(url.includes('/signals?'))return response(existing,{status:existingFails?503:200,url:internalRedirect?'https://attacker.example/read':url,redirected:internalRedirect});
   if(url.endsWith('/api/briefing'))return response(brief,{status:briefFails?503:200,url});
   return response({}, {status:404,url});
  }
  if(url===PROVIDER)return response(providerBody,{url:providerRedirect?'https://attacker.example/model':url,redirected:providerRedirect});
  if(url.includes('railway.app')||url.includes('resend'))return response({}, {status:503,url});
  const i=++sources;
  return response(SOURCE_BODY,{status:i<=sourceFailures?503:200,url:sourceCrossOrigin&&i===1?'https://attacker.example/poisoned':url,redirected:sourceCrossOrigin&&i===1,json:false});
 };
 return {calls,fetchImpl};
}
async function run(env=ENV,settings={}){
 const old=globalThis.fetch,f=stubFetch(settings);globalThis.fetch=f.fetchImpl;
 try { const r=await worker.fetch(req(),env);return{response:r,body:await r.json(),calls:f.calls}; }
 finally{globalThis.fetch=old;}
}
const internalWrites=calls=>calls.filter(c=>c.url.startsWith(ORIGIN+'/')&&c.method==='POST');
const assertNoQueue=calls=>assert.equal(internalWrites(calls).length,0);
test('POST is fail-closed without configured trigger secret',async()=>{
 assert.equal(isAuthorizedTrigger(req(),{}),false);assert.equal((await worker.fetch(req(),{})).status,401);
});
test('trigger requires the exact bearer token',()=>{
 assert.equal(isAuthorizedTrigger(req('wrong'),ENV),false);assert.equal(isAuthorizedTrigger(req(),ENV),true);
});
test('direct approval helper remains disabled even with configured origin/key: no canonical receipt/tenant/idempotency proof',async()=>{
 const original=globalThis.fetch;let calls=0;globalThis.fetch=async()=>{calls++;return response({}, {status:201,url:ORIGIN+'/api/market-intelligence/outbound-approvals'});};
 try{
  await assert.rejects(queueEmailApproval(ENV,{to:'fixture@example.invalid',subject:'test',html:'fixture'}),/CANONICAL_APPROVAL_TRANSPORT_UNVERIFIED/);
  assert.equal(calls,0);
 }finally{globalThis.fetch=original;}
});
test('missing origin prevents an authorized trigger from making any external request',async()=>{
 const {response,body,calls}=await run({...ENV,FEIGIN_MI_API_ORIGIN:undefined});
 assert.equal(response.status,503);assert.equal(body.status,'UNAVAILABLE');assert.equal(calls.length,0);
});
test('unapproved destination cannot receive bearer; readiness identifies invalid configuration',async()=>{
 for(const origin of ['https://legacy.up.railway.app','http://office.feiginelectric.tech','https://office.feiginelectric.tech.attacker.example','https://office.feiginelectric.tech/path','https://u:pass@office.feiginelectric.tech','https://office.feiginelectric.tech?x=1']){
  assert.ok(configurationIssues({...ENV,FEIGIN_MI_API_ORIGIN:origin}).includes('FEIGIN_MI_API_ORIGIN'));
  const {response,calls}=await run({...ENV,FEIGIN_MI_API_ORIGIN:origin});assert.equal(response.status,503);assert.equal(calls.length,0);
 }
 assert.ok(configurationIssues({...ENV,MISSION_CONTROL_API_KEY:undefined}).includes('MISSION_CONTROL_API_KEY'));
});
test('all seven pages read and valid end_turn empty result is COMPLETE with NO_NEW_SIGNALS, draft only',async()=>{
 const {response,body,calls}=await run();
 assert.equal(response.status,202);assert.equal(body.status,'COMPLETE');assert.equal(body.signal_result,'NO_NEW_SIGNALS');
 assert.equal(body.sources.retrieved,7);assert.equal(body.sources.expected,7);
 assert.equal(body.approval_state,'HOLD_CANONICAL_TRANSPORT_UNVERIFIED');
 assert.equal(body.signals.write_state,'NOT_ATTEMPTED');assert.equal(body.signals.saved,null);assert.equal(body.signals.failed,null);
 assert.equal(body.draft.status,'HOLD_NOT_ENQUEUED');assertNoQueue(calls);
 assert.ok(calls.filter(c=>c.url.startsWith(ORIGIN+'/')).every(c=>c.redirect==='error'&&c.headers.Authorization==='Bearer fixture-api'));
 assert.ok(calls.every(c=>c.redirect==='error'));
 assert.equal(calls.filter(c=>c.url===PROVIDER).length,1);
});
test('all public sources failed is UNAVAILABLE and no model or writes',async()=>{
 const {response,body,calls}=await run(ENV,{sourceFailures:7});
 assert.equal(response.status,503);assert.equal(body.status,'UNAVAILABLE');assert.equal(body.signal_result,'UNKNOWN');
 assert.equal(body.sources.retrieved,0);assert.equal(body.sources.expected,7);assert.equal(body.draft,null);
 assert.equal(calls.filter(c=>c.url===PROVIDER).length,0);assertNoQueue(calls);
});
test('one inaccessible public source remains PARTIAL, empty model response is not proof of no signals',async()=>{
 const {response,body,calls}=await run(ENV,{sourceFailures:1});
 assert.equal(response.status,207);assert.equal(body.status,'PARTIAL');assert.equal(body.signal_result,'UNKNOWN');
 assert.equal(body.sources.retrieved,6);assert.match(body.draft.html,/PARTIAL/);assertNoQueue(calls);
});
test('all non-end_turn, missing or incomplete completion reasons fail closed',async()=>{
 for(const stop_reason of [undefined,null,'max_tokens','tool_use','pause_turn','refusal','stop_sequence']){
  const {response,body,calls}=await run(ENV,{providerBody:{stop_reason,content:[{type:'text',text:'[]'}]}});
  assert.equal(response.status,503,String(stop_reason));assert.equal(body.status,'UNAVAILABLE');assert.equal(body.signal_result,'UNKNOWN');assert.equal(body.draft,null);assertNoQueue(calls);
 }
});
test('missing, conflicting or non-text provider content is not a successful empty scan',async()=>{
 for(const content of [[],[{type:'text',text:'[]'},{type:'text',text:'[{}]'}],[{type:'tool_use',text:'[]'}],[{type:'text',text:'```json\n[]\n```'}],[{type:'text',text:' '}]]){
  const {response,body,calls}=await run(ENV,{providerBody:{stop_reason:'end_turn',content}});
  assert.equal(response.status,503);assert.equal(body.status,'UNAVAILABLE');assertNoQueue(calls);
 }
});
test('unavailable existing signal list stops before scan or writes',async()=>{
 const {response,body,calls}=await run(ENV,{existingFails:true});assert.equal(response.status,503);
 assert.equal(body.status,'UNAVAILABLE');assert.equal(calls.length,1);assert.match(calls[0].url,/\/signals\?/);
});
test('unavailable briefing stops before scan or writes',async()=>{
 const {response,body,calls}=await run(ENV,{briefFails:true});assert.equal(response.status,503);
 assert.equal(body.status,'UNAVAILABLE');assert.equal(calls.length,2);assert.match(calls[1].url,/\/api\/briefing$/);
});
test('valid public-source hypothesis stays draft-only even if mock POST could return 201/empty JSON',async()=>{
 const {response,body,calls}=await run(ENV,{providerBody:goodModel([evidence])});
 assert.equal(response.status,202);assert.equal(body.status,'COMPLETE');assert.equal(body.signal_result,'CANDIDATES_PREPARED');
 assert.equal(body.signals.accepted,1);assert.equal(body.signals.saved,null);assert.equal(body.signals.write_state,'NOT_ATTEMPTED');
 assert.equal(body.draft.status,'HOLD_NOT_ENQUEUED');assert.match(body.draft.html,/PQ fixture signal/);assertNoQueue(calls);
});
test('unattempted sources counted not checked, not failed',async()=>{
 const {body,calls}=await run({...ENV,ANTHROPIC_KEY:undefined});
 assert.equal(body.sources.checked,0);assert.equal(body.sources.unavailable,0);assert.equal(body.sources.not_checked,7);assert.equal(calls.length,0);
});
test('unsupported model candidate is PARTIAL with rejected count',async()=>{
 const {response,body,calls}=await run(ENV,{providerBody:goodModel([{title:'Unsupported',source_id:99}])});
 assert.equal(response.status,207);assert.equal(body.signals.rejected,1);assert.equal(body.signal_result,'UNKNOWN');assertNoQueue(calls);
});
test('cross-origin public retrieval cannot enter the model prompt, causes PARTIAL',async()=>{
 const {response,body,calls}=await run(ENV,{sourceCrossOrigin:true});
 assert.equal(response.status,207);assert.equal(body.sources.retrieved,6);
 const call=calls.find(c=>c.url===PROVIDER);assert.ok(call);assert.doesNotMatch(call.body,/attacker\.example/);assertNoQueue(calls);
});
test('provider and internal cross-origin redirects fail closed before using redirected content',async()=>{
 const provider=await run(ENV,{providerRedirect:true});assert.equal(provider.response.status,503);assertNoQueue(provider.calls);
 const internal=await run(ENV,{internalRedirect:true});assert.equal(internal.response.status,503);assert.equal(internal.calls.length,1);assertNoQueue(internal.calls);
});
test('untrusted text is escaped and only approved HTTPS source links rendered',async()=>{
 const malicious={title:'<img src=x onerror=alert(1)>',summary:'A & B "quoted"',next_step:'<script>bad</script>',priority:'P1',sector:'<b>bad</b>',owner:'"bad"',confidence:'<svg/onload=bad>',source_url:'javascript:alert(1)'};
 const {body,calls}=await run(ENV,{existing:[malicious,{...malicious,title:'Second',source_url:'https://attacker.example/'}],brief:{date:'<date>',priorities:[{text:'<iframe>bad</iframe>'}]},providerBody:goodModel([{...evidence,title:'<i>Hypothesis</i>',summary:'<svg>unsafe</svg>'}])});
 const html=body.draft.html;
 assert.match(html,/&lt;img/);assert.match(html,/A &amp; B &quot;quoted&quot;/);assert.match(html,/&lt;iframe/);assert.match(html,/&lt;i&gt;Hypothesis/);
 assert.doesNotMatch(html,/<img|<script|<iframe|<svg|<i>Hypothesis|href="javascript:|href="https:\/\/attacker\.example/);
 assert.match(html,/href="https:\/\/www\.ure\.gov\.pl/);assertNoQueue(calls);
});
test('concurrent daily triggers never create duplicate writes or approvals',async()=>{
 const original=globalThis.fetch,f=stubFetch({providerBody:goodModel([evidence])});globalThis.fetch=f.fetchImpl;
 try{
  const results=await Promise.all([worker.fetch(req(),ENV),worker.fetch(req(),ENV)]);
  for(const result of results){const b=await result.json();assert.equal(b.approval_state,'HOLD_CANONICAL_TRANSPORT_UNVERIFIED');assert.equal(b.draft.status,'HOLD_NOT_ENQUEUED');}
  assertNoQueue(f.calls);
 }finally{globalThis.fetch=original;}
});
