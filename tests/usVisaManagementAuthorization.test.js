import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildVerifiedManagementScope, managementAccess, isManagementViewer, assertManagementTaskOrder, assertManagementCurrentDay, resolveVerifiedUsVisaManagementScope, validTaskOrder } from '../src/services/usVisa/usVisaManagementAuthorization.js';
import { createManagementScopeGuard, restrictManagementRead, denyUnscopedManagementReport, requireCurrentManagementReport } from '../src/middleware/usVisa/usVisaManagementScopeMiddleware.js';

const today='2026-12-16';
const makeUser=(access=5,uid='500')=>({adminAccess:access,tokenType:'admin',tokenSource:'admin',username:uid,gy_emp_id:'91',id:'81'});
const agent=(id,uid,manager,tl,taskOrder='GSS TO10 - SEASIA',extra={})=>({id,sibs_id:uid,manager_sibs_id:manager,team_leader_sibs_id:tl,task_order:taskOrder,status:'Active',organizational_role:'AGENT',role_review_status:'VERIFIED',hierarchy_sync_status:'VERIFIED',kronos_account_id:20,kronos_membership_status:'CURRENT_US_VISA',kronos_user_status:0,us_visa_join_date:'2026-01-01',...extra});
const rows=()=>[
  agent(1,'101','500','800'),agent(2,'102','500','801','TO4'),agent(3,'103','501','802'),
  agent(4,'104','500',null,'TO12'),
  agent(5,'800','500',null,'TO10',{organizational_role:'TEAM_LEADER',kronos_account_id:78,kronos_membership_status:'OTHER_ACCOUNT'}),
  agent(6,'801','500',null,'TO4',{organizational_role:'TEAM_LEADER',kronos_account_id:78,kronos_membership_status:'OTHER_ACCOUNT'}),
  agent(7,'802','501',null,'TO10',{organizational_role:'TEAM_LEADER',kronos_account_id:78,kronos_membership_status:'OTHER_ACCOUNT'}),
];
const evidence=(user=makeUser(),ledgerRows=rows())=>({user,today,ledgerRows,identityRows:[{employeeCode:user.username,employeeId:user.gy_emp_id,userId:user.id,userStatus:0}],grantRows:[{employeeCode:user.username,employeeId:user.gy_emp_id,accountId:20,access:user.adminAccess}]});
const scope=(user=makeUser(),ledger=rows())=>buildVerifiedManagementScope(evidence(user,ledger));
const response=()=>({statusCode:200,status(n){this.statusCode=n;return this;},json(b){this.body=b;return this;},headers:{},set(k,v){this.headers[k]=v;}});
const src=(path)=>readFileSync(new URL(`../../${path}`,import.meta.url),'utf8');

test('OM scope includes managed agents, direct reports, and managed TL ledger rows only',()=>{
  const s=scope();assert.deepEqual(s.agentUids,['101','102','104']);assert.deepEqual(s.teamLeaderUids,['800','801']);assert.deepEqual(s.ledgerIds,[1,2,4,5,6]);assert.deepEqual(s.taskOrderIds,['TO10','TO4','TO12']);assert.equal(s.assignments.find(a=>a.employeeUid==='104').teamLeaderUid,null);
});
test('TL cannot see another team in the same Task Order or the management roster',()=>{
  const s=scope(makeUser(8,'800'));assert.deepEqual(s.agentUids,['101']);assert.deepEqual(s.ledgerIds,[1]);assert.deepEqual(s.taskOrderIds,['TO10']);assert.throws(()=>assertManagementTaskOrder(s,'TO4'),{code:'TASK_ORDER_OUT_OF_SCOPE'});assert.equal(assertManagementTaskOrder(s,'TO 10'),'TO10');
});
test('role parsing matches role middleware fallback; no zero-claim bypass',()=>{
  for(const v of [0,'0',null,undefined,'bad',-1]){assert.equal(managementAccess({adminAccess:v,role:' TL '}),8);assert.equal(isManagementViewer({adminAccess:v,role:'OM'}),true);}assert.equal(isManagementViewer({adminAccess:9,role:'om'}),false);
});
test('reject stale role claims, other-account grants and conflicting HRIS identities',()=>{
  for(const mutate of [e=>e.grantRows=[],e=>e.grantRows[0].accountId=77,e=>e.grantRows[0].access=8,e=>e.grantRows[0].employeeId='99',e=>e.grantRows.push({...e.grantRows[0],access:8}),e=>e.grantRows[0].employeeCode='501']){const e=evidence();mutate(e);assert.throws(()=>buildVerifiedManagementScope(e),{code:'US_VISA_ACCOUNT_GRANT_REQUIRED'});}
});
test('reject inactive, mismatched or duplicate Kronos identity and wrong token source',()=>{
  for(const mutate of [e=>e.identityRows=[],e=>e.identityRows[0].userStatus=1,e=>e.identityRows[0].employeeCode='501',e=>e.identityRows[0].userId='82',e=>e.identityRows[0].employeeId='92',e=>e.identityRows.push({...e.identityRows[0]})]){const e=evidence();mutate(e);assert.throws(()=>buildVerifiedManagementScope(e),{code:'US_VISA_IDENTITY_UNVERIFIED'});}
  for(const mutate of [e=>e.user.tokenSource='employee',e=>e.user.tokenType='employee',e=>delete e.user.gy_emp_id,e=>delete e.user.username]){const e=evidence();mutate(e);assert.throws(()=>buildVerifiedManagementScope(e),{code:'US_VISA_IDENTITY_REQUIRED'});}
});
test('exclude ambiguous ledger identities, unverified and inactive rows, and name-only relationships',()=>{
  const ledger=[...rows(),agent(10,'SIB-101','501','802'),agent(11,'111','500','800','TO14',{hierarchy_sync_status:'PARTIAL'}),agent(12,'112','500','800','TO14',{kronos_user_status:null}),agent(13,'113','500','800','TO14',{role_review_status:'NEEDS_REVIEW'}),agent(14,'114','500','800','TO14',{kronos_membership_status:'US_VISA_NAME_MATCH'}),agent(15,'115','500','800','TO14',{us_visa_departure_date:'2026-12-15'}),agent(16,'116','500','800','TO14',{us_visa_join_date:'2027-01-01'}),agent(17,'117',null,null,'TO14',{manager:'Manager A'}),agent(18,'118','500','802','TO14')];
  assert.deepEqual(scope(makeUser(),ledger).agentUids,['102','104']);
});
test('no scope does not become unrestricted; ambiguous Task Orders cannot authorize either profile',()=>{
  const s=scope(makeUser(8,'899'));assert.deepEqual(s.agentUids,[]);assert.deepEqual(s.ledgerIds,[]);assert.deepEqual(s.taskOrderIds,[]);assert.throws(()=>assertManagementTaskOrder(s,'TO10'),{status:403});assert.equal(validTaskOrder('TO4 / TO10'),null);assert.equal(validTaskOrder('GSS 2.0 TO10 - SEASIA'),'TO10');assert.equal(validTaskOrder('#REF! TO10'),null);
});
test('historical, future, implicit and multi-day reporting periods are denied',()=>{
  const s=scope();assert.doesNotThrow(()=>assertManagementCurrentDay(s,{period:'custom',dateFrom:today,dateTo:today}));assert.doesNotThrow(()=>assertManagementCurrentDay(s,{period:'custom',from:today,to:today}));for(const q of [{},{period:'monthly',dateFrom:today,dateTo:today},{period:'custom',dateFrom:'2026-12-15',dateTo:today},{period:'custom',dateFrom:today,dateTo:'2026-12-17'},{period:'custom',dateFrom:today,dateTo:today,referenceDate:'2026-11-01'},{period:'custom',dateFrom:[today],dateTo:today}])assert.throws(()=>assertManagementCurrentDay(s,q),{code:'US_VISA_HISTORICAL_SCOPE_UNVERIFIED'});
});
test('fresh request evidence revokes access after HRIS grant or hierarchy changes',async()=>{
  const user=makeUser();let state=evidence(user);let reads=0;const loadEvidence=async()=>{reads++;return state;};const now=new Date('2026-12-16T00:00:00Z');const resolve=()=>resolveVerifiedUsVisaManagementScope(user,{loadEvidence,now});assert.ok((await resolve()).agentUids.includes('101'));state={...state,ledgerRows:state.ledgerRows.map(r=>r.id===1?{...r,manager_sibs_id:'501',team_leader_sibs_id:'802'}:r)};assert.ok(!(await resolve()).agentUids.includes('101'));state={...state,grantRows:[]};await assert.rejects(resolve,{code:'US_VISA_ACCOUNT_GRANT_REQUIRED'});assert.equal(reads,3);
});
test('middleware fail closed on denied scope and source error, preserve privileged roles',async()=>{
  const req={user:makeUser()},res=response();let called=0;const ok=createManagementScopeGuard(async()=>scope());await ok(req,res,()=>called++);assert.equal(called,1);assert.equal(res.headers['Cache-Control'],'private, no-store');assert.ok(req.usVisaManagementScope.agentUids.includes('101'));
  const denied=response();await createManagementScopeGuard(async()=>{throw Object.assign(new Error('denied'),{status:403,code:'DENIED'});})({user:makeUser()},denied,()=>called++);assert.equal(denied.statusCode,403);
  const failed=response();await createManagementScopeGuard(async()=>{throw new Error('private database details');})({user:makeUser()},failed,()=>called++);assert.equal(failed.statusCode,503);assert.ok(!JSON.stringify(failed.body).includes('private database'));
  await createManagementScopeGuard(async()=>{throw new Error('unexpected');})({user:{adminAccess:9}},response(),()=>called++);assert.equal(called,2);
});
test('write guard, unscoped reports and empty current report stop before handlers',()=>{
  let called=0;for(const method of ['POST','PUT','PATCH','DELETE']){const r=response();restrictManagementRead({user:makeUser(),method},r,()=>called++);assert.equal(r.statusCode,403);}const denied=response();denyUnscopedManagementReport({user:makeUser(8,'800')},denied,()=>called++);assert.equal(denied.statusCode,403);const empty=response();requireCurrentManagementReport({usVisaManagementScope:scope(makeUser(8,'899')),query:{period:'custom',dateFrom:today,dateTo:today}},empty,()=>called++);assert.equal(empty.statusCode,200);assert.deepEqual(empty.body.data.agents,[]);assert.deepEqual(empty.body.data.scope.employeeUids,[]);restrictManagementRead({user:makeUser(),method:'GET'},response(),()=>called++);denyUnscopedManagementReport({user:{adminAccess:9}},response(),()=>called++);assert.equal(called,2);
});
test('route source contracts: restricted writes, scoped reads, separate incentives, no broad OM/TL reports',()=>{
  const master=src('routes/masterdata.js');assert.match(master,/requireRole\(\[5, 6, 7, 8, 9, 10, 11\]\),\s*restrictManagementRead,\s*requireVerifiedManagementScope/);assert.match(master,/whereClauses\.push\(ids\.length \? `l\.id IN/);assert.match(master,/countQuery \+= ` WHERE \$\{whereClauses\.join/);assert.match(master,/dataQuery \+= ` WHERE \$\{whereClauses\.join/);
  const task=src('routes/task-orders.js');assert.match(task,/scopedRead = \[authMiddleware, requireRole\(\[5, 7, 8, 9\]\), requireVerifiedManagementScope\]/);for(const line of task.split('\n').filter(l=>/router\.(post|put|delete)/.test(l)))assert.ok(line.includes('...privileged'));
  const staffing=src('routes/staffingRequirements.js');for(const line of staffing.split('\n').filter(l=>/router\.(post|put|delete)/.test(l)))assert.ok(line.includes('requireRole([9])'));assert.match(staffing,/get\('\/staffing-requirements\/coverage'.*denyUnscopedManagementReport/);assert.match(staffing,/get\('\/staffing-requirements'.*requireVerifiedManagementScope/);
  const report=src('routes/performance.js');assert.match(report,/requirePerformanceViewer = \[\s*authMiddleware,\s*requireRole\(\[5, 6, 7, 8, 9, 10\]\),\s*denyUnscopedManagementReport/);assert.match(report,/employee-incentives', authMiddleware, requireEmployeeIncentiveAccess/);assert.match(src('routes/usVisa/usVisaImports.js'),/requireRole\(\[8\]\),\s*denyUnscopedManagementReport/);
});
test('Kronos fallback authorizes only the verified current hierarchy without synthetic HRIS grants',()=>{
  for(const [access,uid,accountId,expected] of [[5,'500',77,['101','102','104']],[8,'800',78,['101']]]){
    const e=evidence(makeUser(access,uid));e.grantRows=[];e.identityRows[0].accountId=accountId;e.authorization={source:'KRONOS_FALLBACK',access,kronosAccountId:accountId,assignedRows:[]};assert.deepEqual(buildVerifiedManagementScope(e).agentUids,expected);
    assert.deepEqual(buildVerifiedManagementScope({...e,ledgerRows:[]}).agentUids,[]);
    assert.throws(()=>buildVerifiedManagementScope({...e,identityRows:[{...e.identityRows[0],accountId:20}]}),{code:'US_VISA_ACCOUNT_GRANT_REQUIRED'});
    for(const a of [{...e.authorization,kronosAccountId:20},{...e.authorization,access:9},{...e.authorization,assignedRows:[{accountId:99}]}]) assert.throws(()=>buildVerifiedManagementScope({...e,authorization:a}),{code:'US_VISA_ACCOUNT_GRANT_REQUIRED'});
  }
});

test('current managed staffing count excludes other Task Orders and non-authorized agents, not a target variance',async()=>{const {currentManagedAgentCount}=await import('../src/services/usVisa/usVisaManagementAuthorization.js');const scope={taskOrderIds:['TO10','TO12'],agentUids:['1','2'],assignments:[{employeeUid:'1',taskOrderId:'TO10'},{employeeUid:'1',taskOrderId:'TO10'},{employeeUid:'2',taskOrderId:'TO12'},{employeeUid:'3',taskOrderId:'TO10'}]};assert.equal(currentManagedAgentCount(scope,'TO10'),1);assert.equal(currentManagedAgentCount(scope,'TO12'),1);assert.throws(()=>currentManagedAgentCount(scope,'TO99'));assert.equal(currentManagedAgentCount({...scope,agentUids:[]},'TO10'),0);});

test('TL EOD scope uses their own verified ledger TO, independently of assigned-agent TOs',()=>{
  const user=makeUser(8,'800');
  const ledger=rows().map(r=>r.id===5?{...r,task_order:'TO16'}:r);
  const result=scope(user,ledger);
  assert.deepEqual(result.eodTaskOrderIds,['TO16']);
  assert.deepEqual(result.taskOrderIds,['TO10']);
  assert.deepEqual(result.agentUids,['101']);
  assert.deepEqual(scope(makeUser(),ledger).eodTaskOrderIds,scope(makeUser(),ledger).taskOrderIds);
  // A TL with no agents can still monitor their explicitly assigned operational TO.
  assert.deepEqual(scope(user,ledger.filter(r=>r.id!==1)).eodTaskOrderIds,['TO16']);
  for(const invalid of [null,{status:'Inactive'},{hierarchy_sync_status:'PARTIAL'},{role_review_status:'NEEDS_REVIEW'},{task_order:'TO10 / TO16'},{task_order:null},{organizational_role:'AGENT'},{kronos_user_status:1}]){
    const changed=invalid?ledger.map(r=>r.id===5?{...r,...invalid}:r):ledger.filter(r=>r.id!==5);
    assert.deepEqual(scope(user,changed).eodTaskOrderIds,[]);
  }
  assert.deepEqual(scope(user,[...ledger,{...ledger.find(r=>r.id===5),id:99,sibs_id:'SIB-800'}]).eodTaskOrderIds,[]);
  assert.deepEqual(scope(user,ledger.map(r=>r.id===5?{...r,task_order:'TO4'}:r)).eodTaskOrderIds,['TO4']);
});
