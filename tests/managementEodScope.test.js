import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolveManagementEodScope,assertManagementEodSkills,appendManagementEodPairs} from '../src/services/usVisa/managementEodScope.js';
import {createManagementEodGuard} from '../src/middleware/usVisa/managementEodReportMiddleware.js';
const snapshot={version:{id:9,versionNumber:9,label:'Current',publishedBy:'SECRET'},profiles:[
 {profileId:1,code:'TO10',name:'SEASIA',active:1,sourceSystem:'FUSECOM'},
 {profileId:2,code:'TO16',name:'Europe',active:1,sourceSystem:'HERODASH'},
 {profileId:3,code:'TO4',name:'PAC',active:1,sourceSystem:'FUSENET'},
 {profileId:4,code:'TO99',name:'Inactive',active:0,sourceSystem:'FUSECOM'}],countries:[
 {profileId:1,countryLabel:'Philippines',countryKey:'philippines'}, {profileId:1,countryLabel:'Vietnam',countryAliases:['Viet Nam']},
 {profileId:2,countryLabel:'France'}, {profileId:3,countryLabel:'Australia'},
 {profileId:1,countryLabel:'Conflict'}, {profileId:3,countryLabel:'Conflict'}, {profileId:4,countryLabel:'Inactive'}]};
const today='2026-12-16', date={dateFrom:'2026-10-01',dateTo:'2026-10-01'};
const scope=(...taskOrderIds)=>({taskOrderIds,today});
const run=(q={},kind='calls',s=scope('TO10','TO16'))=>resolveManagementEodScope(s,snapshot,{...date,...q},kind);
test('all assigned TOs and source pairs, shared TO parity, no global metadata',()=>{
 const all=run({_t:'1797460000000'});assert.equal(all.reportQuery._t,undefined);assert.equal(all.reportQuery.taskOrder,'TO10,TO16');assert.deepEqual(all.countryScopes,{TO10:['Philippines','Vietnam'],TO16:['France']});assert.equal(all.reportQuery.taskOrderVersionId,'9');assert.equal(all.version.publishedBy,undefined);assert.deepEqual(all.pairs.map(p=>p.sourceSystem),['FUSECOM','HERODASH']);assert(!all.pairs.flatMap(p=>p.countries).includes('australia'));assert(!all.pairs.flatMap(p=>p.countries).includes('conflict'));
 assert.deepEqual(run({taskOrder:'TO10'}).pairs,run({},'calls',scope('TO10')).pairs);
 assert.equal(run({sourceSystem:'HERODASH'}).reportQuery.taskOrder,'TO16');assert.deepEqual(run({country:'Viet Nam'}).eligibleCountryKeys,['vietnam']);
});
test('denies unauthorized and mixed filters, old versions, malformed dates and duplicate query parameters',()=>{
 for(const q of [{taskOrder:'TO4'},{taskOrder:'TO10,TO4'},{taskOrder:'ALL,TO4'},{taskOrder:'TO99'},{sourceSystem:'FUSENET'},{taskOrder:'TO10',sourceSystem:'HERODASH'},{country:'Australia'},{country:'Conflict'},{taskOrderVersionId:'8'},{taskOrderVersionId:'9'},{taskOrder:['TO10']},{_t:'invalid'},{taskOrder:'TO10',country:'France'},{dateTo:'2026-10-02'},{dateFrom:'2026-02-30',dateTo:'2026-02-30'},{dateFrom:'2026-12-17',dateTo:'2026-12-17'}])assert.throws(()=>run(q),{status:403},JSON.stringify(q));
 assert.throws(()=>run({},'calls',null),{status:403});assert.throws(()=>run({sourceSystem:'HERODASH'},'emails'),{status:403});
});
test('SQL pairs bind the source to its own countries; no scope fails closed and WFM is unchanged',()=>{
 const c=[],v=[];appendManagementEodPairs(c,v,run().pairs,p=>`country IN (${p})`);
 assert.match(c[0],/source_system = \? AND country IN .* OR .*source_system = \? AND country IN/);assert.equal(v[0],'FUSECOM');assert.equal(v[v.indexOf('HERODASH')+1],'france');assert(!v.includes('australia'));assert.equal((c[0].match(/\?/g)||[]).length,v.length);
 const c2=[],v2=[];appendManagementEodPairs(c2,v2,run().pairs,p=>`(country IN (${p}) OR fallback IN (${p}))`,2);assert.equal((c2[0].match(/\?/g)||[]).length,v2.length);
 const empty=[];appendManagementEodPairs(empty,[],[],p=>p);assert.deepEqual(empty,['1 = 0']);const wfm=[];appendManagementEodPairs(wfm,[],undefined,p=>p);assert.deepEqual(wfm,[]);
});
test('skill validation allows current category filters but denies arbitrary foreign skills',()=>{assert.doesNotThrow(()=>assertManagementEodSkills(['All English','Philippines English NIV'],{Philippines:['Philippines English NIV']}));assert.throws(()=>assertManagementEodSkills(['Australia English NIV'],{Philippines:['Philippines English NIV']}),{status:403});});
function response(){return {code:200,body:null,status(n){this.code=n;return this;},json(b){this.body=b;return this;}};}
test('management middleware pins current snapshot, forwards scoped query and returns empty without source queries',async()=>{
 let reads=0,passed=0;const deps={readSnapshot:async id=>{assert.equal(id,'current');return snapshot;},callSkills:async opts=>{reads++;assert(opts.managementEodPairs.length);return {Philippines:['Philippines English NIV']};}};
 const guard=createManagementEodGuard('calls',deps);const req={user:{adminAccess:8},usVisaManagementScope:scope('TO10'),query:{...date,skill:'Philippines English NIV'}};await guard(req,response(),()=>passed++);assert.equal(passed,1);assert.equal(req.managementEod.reportQuery.taskOrder,'TO10');assert.equal(reads,1);
 const empty=response();await guard({user:req.user,usVisaManagementScope:scope(),query:date},empty,()=>assert.fail());assert.deepEqual(empty.body.data,[]);assert.equal(reads,1);
 const denied=response();await guard({...req,query:{...date,taskOrder:'TO4'}},denied,()=>assert.fail());assert.equal(denied.code,403);
 const wfm={user:{adminAccess:9},query:{taskOrderVersionId:'1'}};await guard(wfm,response(),()=>passed++);assert.equal(passed,2);assert.equal(wfm.managementEod,undefined);
});
test('metadata and email paths reuse authorized current snapshot; lookup failure never widens',async()=>{
 const deps={readSnapshot:async()=>snapshot,callSkills:async({managementEodPairs})=>{assert.equal(managementEodPairs.length,1);return {Philippines:['Philippines NIV']};},chatSkills:async()=>({Philippines:['Philippines CHAT']})};
 const req={user:{adminAccess:5},usVisaManagementScope:scope('TO10'),query:{taskOrderVersionId:'current',_t:'1797460000000'}};
 const metadata=response();await createManagementEodGuard('metadata',deps)(req,metadata,()=>assert.fail());assert.deepEqual(metadata.body.taskOrders.map(o=>o.value),['TO10']);assert.deepEqual(metadata.body.chatSkillsByCountry,{Philippines:['Philippines CHAT']});assert(!JSON.stringify(metadata.body).includes('Australia'));
 const profiles=response();await createManagementEodGuard('metadata',deps)({...req,query:{reportType:'PROFILE_ONLY'}},profiles,()=>assert.fail());assert.deepEqual(profiles.body.skillsByCountry,{});
 const email={...req,query:date};await createManagementEodGuard('emails',deps)(email,response(),()=>assert.equal(email.managementEod.reportQuery.taskOrder,'TO10'));
 const fail=response();await createManagementEodGuard('emails',{readSnapshot:async()=>{throw new Error('DB failure');}})(email,fail,()=>assert.fail());assert.equal(fail.code,503);
});
test('only approved EOD paths have management scope guard; repositories use paired predicate before grouping',()=>{
 const src=p=>readFileSync(new URL('../../'+p,import.meta.url),'utf8');const routes=src('routes/performance.js');for(const [path,kind] of [['calls-report','calls'],['emails-report','emails'],['chat-report','chats'],['skills','metadata'],['calls-report/skills','callSkills']])assert.match(routes,new RegExp(`"/kpis/${path}",\\s*authMiddleware, requireRole\\(.*?\\), requireVerifiedManagementScope, createManagementEodGuard\\('${kind}'\\)`));
 assert.match(routes,/\/kpis\/task-order-versions', \.\.\.requirePerformanceViewer/);assert.match(routes,/\/kpis\/calls",\s*\.\.\.requirePerformanceViewer/);assert.match(routes,/req.params.kind==='occupancy'\?next\(\)/);
 for(const p of ['repositories/usVisa/calls/callKpiRepository.js','repositories/usVisa/chats/usVisaChatKpiRepository.js'])assert.match(src(p),/appendManagementEodPairs\(conditions, values, managementEodPairs/);
 assert.match(src('services/kpi/usVisa/email/emailKpiQueryService.js'),/sourceRows.filter\(row=>countryKeys.has\(normalizeCountryOwnershipKey\(row.countryRegion\)\)\)/);
});

test('TL EOD uses only their own ledger TO; source filtering is unavailable, OM behavior remains intact',()=>{
 const tl={...scope('TO10','TO4'),accessValue:8,eodTaskOrderIds:['TO16']};
 for(const kind of ['calls','chats','emails','metadataCalls','metadataChats','profiles','callSkills']){
  const result=run({},kind,tl);
  assert.deepEqual(result.taskOrders.map(o=>o.value),['TO16']);
  assert.equal(result.reportQuery.taskOrder,'TO16');
  assert.deepEqual(result.countryScopes,{TO16:['France']});
  assert.throws(()=>run({taskOrder:'TO10'},kind,tl),{status:403,code:'EOD_TASK_ORDER_OUT_OF_SCOPE'});
  assert.throws(()=>run({sourceSystem:'HERODASH'},kind,tl),{status:403,code:'EOD_TL_SOURCE_FILTER_RESTRICTED'});
  assert.throws(()=>run({source:'HERODASH'},kind,tl),{status:403,code:'EOD_TL_SOURCE_FILTER_RESTRICTED'});
  assert.equal(run({},kind,{...tl,eodTaskOrderIds:[]}).empty,true);
  assert.equal(run({},kind,{...tl,eodTaskOrderIds:undefined}).empty,true);
 }
 const all=run({sourceSystem:'US_VISA'},'calls',tl);
 assert.equal(all.reportQuery.sourceSystem,'US_VISA');
 assert.deepEqual(all.pairs.map(p=>p.sourceSystem),['HERODASH']);
 const om={...scope('TO10','TO16'),accessValue:5,eodTaskOrderIds:['TO10','TO16']};
 assert.equal(run({sourceSystem:'FUSECOM'},'calls',om).reportQuery.taskOrder,'TO10');
});
