import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {KRONOS_ACCOUNT_ROLE_MAP,resolvePmsAuthorization,assertCurrentAdminAuthorization,revalidateAdminSession,fallbackRouteAllowed,projectIndependentFrontStepsAccess,isFrontStepsRequest,loadCurrentIdentity,loadCredentialIdentity,fetchLiveUser,coalesceIdentityLookup,identityUser} from '../src/services/auth/pmsAuthorizationService.js';
const identity=(accountId=77)=>({employeeCode:'4887',employeeId:1270,userId:80,userStatus:0,accountId,accountName:KRONOS_ACCOUNT_ROLE_MAP[accountId]?.name??(accountId===79?'Attrited':'US Visa')});
const profile=(id=77,name='Managers',extra={})=>({success:true,data:{gy_emp_code:'4887',gy_emp_id:1270,gy_acc_id:id,gy_emp_account:name,...extra}});
const grant=(access=5,accountId=20)=>({employeeCode:'4887',employeeId:1270,access,accountId});
const session={username:'4887',id:80,gy_emp_id:1270};
const users=[{gy_user_id:80,gy_user_code:'4887',gy_user_status:0}];
const live=(response=profile(),records=users,token=session)=>loadCurrentIdentity(token,{fetchEmployee:async code=>{assert.equal(code,token.username);return response;},findUsers:async()=>records});
const resolve=async(id=77,n='Managers',rows=[])=>resolvePmsAuthorization(await live(profile(id,n)),{assignedRows:rows});
const src=path=>readFileSync(new URL(`../../${path}`,import.meta.url),'utf8');
test('explicit access keeps established role priority after live identity verification',async()=>{
  const a=await resolvePmsAuthorization(identity(),{assignedRows:[grant(5),grant(7,0),grant(9,50)]});assert.equal(a.access,7);assert.equal(a.role,'admin');assert.equal(a.source,'ASSIGNED_ACCOUNTS');
});
test('verified ID/name pairs resolve every approved mapping, with no Super Admin fallback',async()=>{
  for(const [id,m] of Object.entries(KRONOS_ACCOUNT_ROLE_MAP)){const a=await resolve(Number(id),` ${m.name.toUpperCase()} `);assert.equal(a.access,m.access);assert.equal(a.source,'KRONOS_FALLBACK');assert.deepEqual(a.assignedRows,[]);assert.notEqual(a.access,7);}
});
test('ordinary and Admin account classification never escalates',async()=>{
  for(const [id,n] of [[20,'US Visa'],[56,'Admin'],[42,'Software Management '],[64,'FrontSteps'],[0,'']]){const a=await resolve(id,n);assert.equal(a.role,'employee');assert.equal(a.access,null);}
});
test('zero-level explicit assignment and explicit-only admin login suppress fallback',async()=>{
  for(const options of [{assignedRows:[grant(0)]},{assignedRows:[],assignedOnly:true}]){const a=await resolvePmsAuthorization(identity(),{...options});assert.equal(a.access,null);}
});
test('assignment and identity conflicts fail closed; no fallback on HRIS failure',async()=>{
  for(const rows of [[{...grant(),employeeId:1}],[{...grant(),employeeCode:'X'}],[grant(5),grant(8)],[grant(99)]]) await assert.rejects(resolvePmsAuthorization(identity(),{assignedRows:rows}),{status:403});
  await assert.rejects(resolvePmsAuthorization(identity(),{loadAssigned:async()=>{throw Error('database down');}}),{status:503});
});
test('reject malformed, conflicting or missing API evidence; no fallback to stale role',async()=>{
  for(const response of [profile(78,'Managers'),profile(77,'Team Leaders'),profile(56,'Managers'),profile(77,'')]) await assert.rejects(live(response),{status:403});
  for(const response of [profile(77,'Managers',{gy_emp_code:'1'}),profile(77,'Managers',{gy_emp_id:2})]) await assert.rejects(live(response),{status:401});
  for(const response of [{success:false},{success:true,data:[]}]) await assert.rejects(live(response),{status:503});
  await assert.rejects(loadCurrentIdentity(session,{findUsers:async()=>users,fetchEmployee:async()=>{throw Error('API down');}}),{status:503});
  await assert.rejects(loadCurrentIdentity(session,{findUsers:async()=>users,fetchEmployee:async()=>{throw Object.assign(Error('missing'),{status:404});}}),{status:403});
});
test('inactive and attrited identities are denied even with explicit admin grant',async()=>{
  await assert.rejects(resolvePmsAuthorization({...identity(),userStatus:1},{assignedRows:[grant(7)]}),{status:401});
  await assert.rejects(resolvePmsAuthorization(identity(79),{assignedRows:[grant(7)]}),{status:403});
});
test('current admin session cannot silently change role, grant scope or source',async()=>{
  const explicit=await resolve(77,'Managers',[grant(5)]),fallback=await resolve();
  const old={role:'om',adminAccess:5,assignedAccountIds:['20'],accountId:'20'},newSession={role:'om',adminAccess:5,assignedAccountIds:[],accountId:77};
  assert.equal(assertCurrentAdminAuthorization(old,explicit),explicit);assert.equal(assertCurrentAdminAuthorization(newSession,fallback),fallback);
  assert.throws(()=>assertCurrentAdminAuthorization(old,fallback),{status:401});assert.throws(()=>assertCurrentAdminAuthorization(newSession,explicit),{status:401});
  assert.throws(()=>assertCurrentAdminAuthorization({...old,adminAccess:7},explicit),{status:401});assert.throws(()=>assertCurrentAdminAuthorization({...newSession,accountId:78},fallback),{status:401});
  assert.throws(()=>assertCurrentAdminAuthorization(old,{access:null,role:'employee'}),{status:401});
  let current=explicit;const run=()=>revalidateAdminSession(old,{loadIdentity:async()=>identity(),resolve:async()=>current});await run();current=fallback;await assert.rejects(run,{status:401});
});
test('fallback privileges cannot inherit broad report and write routes',async()=>{
  const om=await resolve(),wfm=await resolve(52,'Reporting and Data Science'),explicit=await resolve(77,'Managers',[grant(5)]);
  for(const path of ['/api/masterdata/ledger','/api/wfm/task-order-ledger/management','/api/wfm/staffing-requirements','/api/kpis/calls-report','/api/kpis/emails-report','/api/kpis/chat-report','/api/kpis/skills','/api/kpis/calls-report/skills','/api/kpis/us-visa/management-operational/occupancy','/api/kpis/us-visa/employee-kpi','/api/kpis/us-visa/employee-kpi/employees/123','/api/kpis/us-visa/employee-kpi/employees/123/daily-history','/api/kronos/accounts','/api/kronos/attendance-sheet','/api/kronos/attendance-sheet/profile-picture/123']){assert.equal(fallbackRouteAllowed(om,'GET',path+'?test=1'),true);assert.equal(fallbackRouteAllowed(om,'POST',path),false);assert.equal(fallbackRouteAllowed(wfm,'GET',path),false);}
  for(const path of ['/api/us-visa/performance/team','/api/us-visa/performance/operations','/api/kpis/us-visa/management-operational/queue','/api/kpis/task-order-versions','/api/kpis/task-order-version-comparison','/api/kpis/calls','/api/kpis/emails','/api/kpis/us-visa/management-operational/calls','/api/kpis/us-visa/management-operational/emails','/api/kpis/us-visa/management-operational/chats','/api/kpis/occupancy','/api/kpis/us-visa/employee-kpi/data-coverage','/api/kpis/us-visa/employee-kpi/configuration','/api/kpis/us-visa/employee-incentives','/api/kronos/employees','/api/frontsteps/ai-report/targets/preview','/api/policy-processing/policies','/api/masterdata/ledger/kronos-sync/apply']) assert.equal(fallbackRouteAllowed(om,'GET',path),false);
  assert.equal(fallbackRouteAllowed(wfm,'GET','/api/users/me'),true);assert.equal(fallbackRouteAllowed(wfm,'POST','/api/users/refresh'),true);assert.equal(fallbackRouteAllowed(explicit,'POST','/api/frontsteps/ai-report/targets/preview'),true);
});
test('login, admin login, profile, refresh preserve two existing JWT signing paths',()=>{
  const s=src('routes/users.js');assert.match(s,/resolveLoginAccess\(user,\{onTiming:/);assert.match(s,/resolveLoginAccess\(user,\{assignedOnly:true\}\)/);assert.match(s,/getSessionAccess\(req,currentUser\)/);assert.match(s,/getSessionAccess\(req,user\)/);assert.match(s,/signAdminToken\(user,role,adminAccess,assignedAccounts,accessibleInterfaces\)/);assert.match(s,/signEmployeeToken\(user,null,'employee',accessibleInterfaces\)/);assert.doesNotMatch(s,/getHighestAdminAccess\(assignedAccounts\)\s*\|\|/);assert.match(s,/tokenType: "employee"/);assert.match(s,/tokenType: "admin"/);assert.match(s,/JWT_ADMIN_SECRET/);assert.match(s,/JWT_SECRET/);assert.match(s,/const cookieName = isAdmin \? "admin_token" : "token"/);assert.match(s,/const employeeToken = signEmployeeToken\(user\)/);
  assert.match(src('middleware/authMiddleware.js'),/await revalidate\(req.user\)/);assert.match(src('middleware/authMiddleware.js'),/fallbackRouteAllowed\(req.pmsAuthorization/);
});

test('independent FrontSteps grant survives inferred role without inherited elevated authority',()=>{
  const admin={username:'4887',role:'om',adminAccess:5,admin_access:5,tokenType:'admin',assignedAccountIds:[],accessibleInterfaces:['FrontSteps']};
  assert.equal(projectIndependentFrontStepsAccess(admin,[]),null);
  assert.equal(projectIndependentFrontStepsAccess(admin,['Unrelated']),null);
  const projected=projectIndependentFrontStepsAccess(admin,['FrontSteps Account']);assert.equal(projected.role,'employee');assert.equal(projected.tokenType,'employee');assert.equal(projected.adminAccess,null);assert.equal(projected.admin_access,null);assert.equal(admin.adminAccess,5);assert.deepEqual(projected.accessibleInterfaces,['FrontSteps Account']);assert.equal(isFrontStepsRequest('/api/frontsteps/ai-report/targets?foo=bar'),true);assert.equal(isFrontStepsRequest('/api/frontsteps-other/'),false);
});


test('6147 login resolves live Team Leaders even if replica account/status/employee ID are stale',async()=>{
  const credential={gy_user_code:'6147',gy_user_id:123,gy_emp_id:999,gy_user_status:1,accountId:20,account:'US Visa'};
  const liveUser=await loadCredentialIdentity(credential,{fetchEmployee:async code=>{assert.equal(code,'6147');return {success:true,data:{gy_emp_code:'6147',gy_emp_id:2142,gy_acc_id:78,gy_emp_account:'Team Leaders',gy_last_working_day:'0000-00-00'}};},findUsers:async code=>{assert.equal(code,'6147');return [{gy_user_code:'6147',gy_user_id:123,gy_user_status:0}];}});
  const resolved=await resolvePmsAuthorization(liveUser,{assignedRows:[]});
  assert.equal(resolved.access,8);assert.equal(resolved.role,'tl');assert.equal(resolved.kronosAccountId,78);assert.equal(identityUser(liveUser).gy_emp_id,2142);
  const jwt={username:'6147',id:123,gy_emp_id:2142,role:'tl',adminAccess:8,accountId:78,assignedAccountIds:[]};
  assert.equal((await revalidateAdminSession(jwt,{loadIdentity:async()=>liveUser,resolve:i=>resolvePmsAuthorization(i,{assignedRows:[]})})).access,8);
});
test('live identity rejects duplicate user code, wrong user ID, inactive or attrited status',async()=>{
  for(const records of [[],[...users,...users],[{...users[0],gy_user_id:81}],[{...users[0],gy_user_status:1}],[{...users[0],gy_user_status:null}]]) await assert.rejects(live(profile(),records),{status:401});
  await assert.rejects(live(profile(79,'Attrited')),{code:'EMPLOYMENT_INELIGIBLE'});
  await assert.rejects(live(profile(20,'Attrited')),{code:'EMPLOYMENT_INELIGIBLE'});
  await assert.rejects(loadCurrentIdentity(session,{fetchEmployee:async()=>profile(),findUsers:async()=>{throw Error('directory unavailable');}}),{status:503});
});
test('direct user status request uses employee code, not internal ID or pagination',async()=>{
  const calls=[];
  const request=async(endpoint,options)=>{calls.push([endpoint,options]);return {success:true,data:{...users[0],gy_password:'not retained'}};};
  const result=await fetchLiveUser('4887',80,{request});
  assert.deepEqual(result,users);assert.deepEqual(calls,[['/api/v1/users/4887',{kpiShared:false}]]);
  await fetchLiveUser('6147',123,{request:async(endpoint,options)=>{assert.equal(endpoint,'/api/v1/users/6147');assert.deepEqual(options,{kpiShared:false});return {success:true,data:{gy_user_code:'6147',gy_user_id:123,gy_user_status:0}};}});
});
test('direct user lookup rejects malformed responses, wrong identity and unavailable API',async()=>{
  const response=data=>({success:true,data});
  for(const r of [response([users[0],users[0]]),response([users[0]]),response([]),response(null),response('invalid'),{success:false}]) await assert.rejects(fetchLiveUser('4887',80,{request:async()=>r}),{status:503});
  for(const r of [response({}),response({...users[0],gy_user_id:81}),response({...users[0],gy_user_code:'999'}),response({...users[0],gy_user_status:null}),response({...users[0],gy_user_status:2})]) await assert.rejects(fetchLiveUser('4887',80,{request:async()=>r}),{status:401});
  let calls=0;await assert.rejects(fetchLiveUser('4887',80,{request:async()=>{calls++;throw Error('down');}}));assert.equal(calls,1);
  await assert.rejects(fetchLiveUser('',80,{request:async()=>{assert.fail('invalid code should not trigger a request');}}),{status:401});
});
test('direct user endpoint preserves active status enforcement and identity binding in the full resolver',async()=>{
  const calls=[];
  const run=(row)=>loadCurrentIdentity(session,{fetchEmployee:async code=>{assert.equal(code,'4887');return profile();},findUsers:(code,id)=>fetchLiveUser(code,id,{request:async(endpoint,options)=>{calls.push([endpoint,options]);return {success:true,data:row};}})});
  assert.equal((await resolvePmsAuthorization(await run(users[0]),{assignedRows:[]})).access,5);
  await assert.rejects(run({...users[0],gy_user_status:1}),{status:401});
  await assert.rejects(run({...users[0],gy_user_id:81}),{status:401});
  assert.deepEqual(calls,Array.from({length:3},()=>['/api/v1/users/4887',{kpiShared:false}]));
});
test('identity lookup coalesces in-flight requests only and retries after failure',async()=>{
  let calls=0,down=false;
  const get=coalesceIdentityLookup(async(code,id)=>{calls++;if(down)throw Error('down');return [code,id];});
  const [a,b,c]=await Promise.all([get('4887',80),get('4887',80),get('4887',81)]);assert.deepEqual(a,b);assert.notDeepEqual(a,c);assert.equal(calls,2);
  await get('4887',80);assert.equal(calls,3);down=true;await assert.rejects(get('4887',80));down=false;await get('4887',80);assert.equal(calls,5);
});
test('zero or missing account ID resolves only an exact allowlisted account name, canonicalizes existing claims',async()=>{
  for(const raw of [0,'0',null,undefined,'']){
    const i=await live(profile(0,' Team   Leaders ',{gy_acc_id:raw}));const a=await resolvePmsAuthorization(i,{assignedRows:[]});assert.equal(i.accountId,78);assert.equal(i.rawKronosAccountId,0);assert.equal(a.access,8);assert.equal(a.kronosAccountId,78);
    assertCurrentAdminAuthorization({role:'tl',adminAccess:8,accountId:78,assignedAccountIds:[]},a);
  }
  for(const n of ['Team Leader','Team Leaders Assistant','Admin','Unknown'])assert.equal((await resolve(0,n)).access,null);
  await assert.rejects(live(profile(77,'Team Leaders')),{code:'KRONOS_ACCOUNT_CONFLICT'});
});
test('6895 past last working day denies even if account name maps to TL; Manila date boundary is inclusive',async()=>{
  const now=new Date('2026-12-16T12:00:00Z');
  const run=(date)=>loadCurrentIdentity({username:'6895',id:99,gy_emp_id:2927},{now,fetchEmployee:async()=>({success:true,data:{gy_emp_code:'6895',gy_emp_id:2927,gy_acc_id:0,gy_emp_account:'Team Leaders',gy_last_working_day:date}}),findUsers:async(code,id)=>{assert.equal(code,'6895');assert.equal(id,'99');return [{gy_user_code:code,gy_user_id:99,gy_user_status:0}];}});
  await assert.rejects(run('2026-11-13'),{code:'EMPLOYMENT_INELIGIBLE'});await assert.rejects(run('2026-02-30'),{code:'EMPLOYMENT_DATE_UNVERIFIED'});
  for(const date of ['2026-12-16','2026-12-17','0000-00-00'])assert.equal((await resolvePmsAuthorization(await run(date),{assignedRows:[]})).access,8);
});
test('employee and direct status lookups run concurrently with no bulk directory fallback',async()=>{
  let release;const gate=new Promise(r=>{release=r;});let started=0;const timing={};
  const task=loadCurrentIdentity(session,{fetchEmployee:async()=>{started++;await gate;return profile();},findUsers:async()=>{started++;await gate;return users;},onTiming:(stage,ms)=>{timing[stage]=ms;}});
  assert.equal(started,2);release();await task;assert.deepEqual(Object.keys(timing).sort(),['employeeApiMs','userStatusApiMs']);
  const source=src('services/auth/pmsAuthorizationService.js');assert.doesNotMatch(source,/fetchWholeLedgerCollection|createLiveUserDirectory/);
});
test('login and management current identity paths no longer query replica status/account',()=>{
  const auth=src('services/auth/pmsAuthorizationService.js');assert.doesNotMatch(auth,/kronosDb|kronosTables/);
  const repo=src('repositories/usVisa/employees/usVisaManagementAuthorizationRepository.js');assert.doesNotMatch(repo,/kronosDb|kronosTables/);assert.match(repo,/authorization\?\.identity \|\| await loadCurrentIdentity/);
  const login=src('routes/users.js');assert.doesNotMatch(login,/u\.gy_user_status|e\.gy_acc_id|loginIdentity\(/);assert.match(login,/await loadCredentialIdentity\(user,\{onTiming\}\)/);
  const legacy=src('routes/login.js').split('router.post("/user"')[1];assert.doesNotMatch(legacy,/gy_user_status|kronosTables\.employee/);assert.match(legacy,/loadCredentialIdentity/);
});
