import { bodReportRouteAllowed, isBodAuthorization } from "./bodReportAccess.js";
// Central role resolution. Authentication and operational scope are separate checks.
import { normalizeLedgerDate, todayInManila } from "../masterdata/employeeLedgerEmploymentStatus.js";
export const KRONOS_ACCOUNT_ROLE_MAP = Object.freeze(Object.fromEntries([
  [77,'Managers',5], [78,'Team Leaders',8], [76,'Senior Managers',10], [59,'SOM',10],
  [29,'BOD',6], [23,'WFM',9], [50,'Forecasting',9], [51,'Scheduling',9],
  [52,'Reporting and Data Science',9], [53,'Real Time Monitoring',9],
].map(([id,name,access])=>[id,Object.freeze({name,access})])));
const priority = [7,6,11,10,5,9,8];
const roles = {7:'admin',6:'bod',5:'om',8:'tl',9:'wfm',10:'som',11:'frontsteps'};
const text = v => String(v ?? '').trim();
const name = v => text(v).replace(/\s+/g,' ').toLowerCase();
const numericId = v => /^\d+$/.test(text(v)) ? Number(v) : NaN;
export const authorizationError = (code,status=403) => Object.assign(new Error('Unable to authorize the current session.'),{code,status});
export function highestAssignedAccess(rows=[]) {
  const values = new Set(rows.map(r=>numericId(r.adminAccess ?? r.admin_access ?? r.access)));
  return priority.find(v=>values.has(v)) ?? null;
}
function assertIdentity(identity) {
  if (!text(identity?.employeeCode) || !text(identity?.employeeId) || !text(identity?.userId) || text(identity.userStatus)!=='0') throw authorizationError('IDENTITY_UNVERIFIED',401);
  if (numericId(identity.accountId)===79) throw authorizationError('EMPLOYMENT_INELIGIBLE',403);
}
export function validateAssignedRows(rows, identity) {
  if (!Array.isArray(rows)) throw authorizationError('AUTHORIZATION_SOURCE_UNAVAILABLE',503);
  for (const r of rows) {
    const id=text(r.gyEmpId ?? r.gy_emp_id ?? r.employeeId), code=text(r.sibsId ?? r.sibs_id ?? r.employeeCode);
    if ((!id&&!code)||(id&&id!==text(identity.employeeId))||(code&&code!==text(identity.employeeCode))) throw authorizationError('ASSIGNMENT_IDENTITY_CONFLICT');
    const access=numericId(r.adminAccess ?? r.admin_access ?? r.access);
    if (![0,...priority].includes(access)) throw authorizationError('ASSIGNMENT_ACCESS_UNVERIFIED');
  }
  // Multiple distinct grants are expected; conflicting grants on the same account are not.
  const seen=new Map();
  for(const r of rows){const key=text(r.accountId??r.account_id);const value=numericId(r.adminAccess??r.admin_access??r.access);if(seen.has(key)&&seen.get(key)!==value) throw authorizationError('ASSIGNMENT_ACCESS_CONFLICT');seen.set(key,value);}
  return rows;
}
export async function loadAssignedAuthorizationRows(identity) {
  const {hrisDb,hrisTables}=await import('../../config/db.js');
  const [rows]=await hrisDb.query(`SELECT gy_emp_id AS employeeId,sibs_id AS employeeCode,account_id AS accountId,admin_access AS access FROM ${hrisTables.assignedAccounts} WHERE CAST(gy_emp_id AS CHAR)=? OR TRIM(sibs_id)=?`,[text(identity.employeeId),text(identity.employeeCode)]);
  return rows;
}
// Only the API supplies current identity and account evidence. The replica is
// used by login routes for password verification only, never role/status checks.
async function getEmployee(code) {
  const {kronosApiRequest}=await import('../kronos/kronosApiClient.js');
  return kronosApiRequest(`/api/v1/employees/${encodeURIComponent(code)}`);
}
// Retrieve the individual user by authenticated employee code. Keep the
// expected internal user ID for identity binding, not for endpoint selection.
// Never fall back to a directory scan or to replica status.
export async function fetchLiveUser(code, userId, {request}={}) {
  const employeeCode=text(code),id=numericId(userId);
  if(!employeeCode||!Number.isSafeInteger(id)||id<=0) throw authorizationError('IDENTITY_UNVERIFIED',401);
  const call=request || (await import('../kronos/kronosApiClient.js')).kronosApiRequest;
  const response=await call(`/api/v1/users/${encodeURIComponent(employeeCode)}`,{kpiShared:false});
  const row=response?.data;
  if(response?.success!==true||!row||typeof row!=='object'||Array.isArray(row)) throw authorizationError('KRONOS_AUTHORIZATION_UNAVAILABLE',503);
  if(text(row.gy_user_code)!==employeeCode||numericId(row.gy_user_id)!==id||!['0','1'].includes(text(row.gy_user_status))) throw authorizationError('IDENTITY_UNVERIFIED',401);
  return [{gy_user_id:row.gy_user_id,gy_user_code:text(row.gy_user_code),gy_user_status:row.gy_user_status}];
}
// Coalesce concurrent requests for the same identity, but retain no completed
// status or profile cache. Demotion/deactivation is checked on the next request.
export function coalesceIdentityLookup(fetchOne) {
  const pending=new Map();
  return (...args)=>{
    const key=JSON.stringify(args);
    if(!pending.has(key)) pending.set(key,Promise.resolve().then(()=>fetchOne(...args)).finally(()=>pending.delete(key)));
    return pending.get(key);
  };
}
const liveUsers=coalesceIdentityLookup(fetchLiveUser);
const coalescedEmployee=coalesceIdentityLookup(getEmployee);
function verifiedAccount(profile){
  const raw=text(profile.gy_acc_id),rawId=raw===''?0:numericId(raw),accountName=text(profile.gy_emp_account);
  if(!Number.isSafeInteger(rawId)||(!accountName&&rawId!==0)) throw authorizationError('KRONOS_ACCOUNT_UNVERIFIED');
  if(rawId===79||name(accountName)==='attrited') throw authorizationError('EMPLOYMENT_INELIGIBLE');
  const exact=Object.entries(KRONOS_ACCOUNT_ROLE_MAP).find(([,m])=>name(m.name)===name(accountName));
  // A missing ID is not contradictory evidence. Use only an exact allowlisted
  // name and normalize to its canonical ID for the existing JWT/scope contract.
  const id=rawId===0&&exact?Number(exact[0]):rawId;
  const mapped=KRONOS_ACCOUNT_ROLE_MAP[id];
  if(mapped&&name(mapped.name)!==name(accountName)) throw authorizationError('KRONOS_ACCOUNT_CONFLICT');
  if(!mapped&&exact) throw authorizationError('KRONOS_ACCOUNT_CONFLICT');
  return {id,accountName,mapped,rawId};
}
function assertLastWorkingDay(value,now){
  const raw=text(value);
  if(!raw||raw==='0000-00-00') return null;
  const date=normalizeLedgerDate(raw);
  if(!date) throw authorizationError('EMPLOYMENT_DATE_UNVERIFIED');
  // The recorded last working day is inclusive in the Manila business timezone.
  if(date<todayInManila(now)) throw authorizationError('EMPLOYMENT_INELIGIBLE');
  return date;
}
export async function loadLiveIdentity(session,{fetchEmployee=coalescedEmployee,findUsers=liveUsers,requireEmployeeId=true,now=new Date(),onTiming}={}) {
  const code=text(session?.username),userId=text(session?.id),employeeId=text(session?.gy_emp_id);
  if(!code||!Number.isSafeInteger(numericId(userId))||numericId(userId)<=0||(requireEmployeeId&&!employeeId)) throw authorizationError('IDENTITY_UNVERIFIED',401);
  let response,users;
  const timed=async(stage,fn)=>{
    const start=performance.now();
    try{return await fn();}finally{try{onTiming?.(stage,Math.round(performance.now()-start));}catch{/* diagnostic only */}}
  };
  try { [response,users]=await Promise.all([timed('employeeApiMs',()=>fetchEmployee(code)),timed('userStatusApiMs',()=>findUsers(code,userId))]); }
  catch(error){if(error?.code==='IDENTITY_UNVERIFIED') throw error;if(error?.status===404) throw authorizationError('KRONOS_EMPLOYEE_OR_USER_NOT_FOUND',403);throw authorizationError('KRONOS_AUTHORIZATION_UNAVAILABLE',503);}
  const profile=response?.data;
  if(response?.success!==true||!profile||typeof profile!=='object'||Array.isArray(profile)||!Array.isArray(users)) throw authorizationError('KRONOS_AUTHORIZATION_UNAVAILABLE',503);
  if(text(profile.gy_emp_code)!==code||(!Number.isSafeInteger(numericId(profile.gy_emp_id))||numericId(profile.gy_emp_id)<=0)||(employeeId&&text(profile.gy_emp_id)!==employeeId)||users.length!==1||text(users[0].gy_user_code)!==code||text(users[0].gy_user_id)!==userId) throw authorizationError('IDENTITY_UNVERIFIED',401);
  const lastWorkingDay=assertLastWorkingDay(profile.gy_last_working_day,now);
  const {id,accountName,rawId}=verifiedAccount(profile);
  const identity={employeeCode:code,employeeId:profile.gy_emp_id,userId:users[0].gy_user_id,userStatus:users[0].gy_user_status,accountId:id,accountName,rawKronosAccountId:rawId,lastWorkingDay,departmentId:profile.gy_dept_id??null};
  assertIdentity(identity);
  // A whitelist for profile responses; never copy credential or unrelated API fields.
  const fields=['gy_emp_fname','gy_emp_mname','gy_emp_lname','gy_emp_fullname','gy_emp_email','gy_dob','gy_gender','gy_civilstatus','gy_home_address','gy_emp_hiredate','gy_contact_num'];
  const employeeProfile=Object.fromEntries(fields.filter(k=>profile[k]!==undefined).map(k=>[k,profile[k]]));
  return Object.freeze({...identity,employeeProfile:Object.freeze(employeeProfile)});
}
export const loadCurrentIdentity=(session,options)=>loadLiveIdentity(session,{...options,requireEmployeeId:true});
export const loadCredentialIdentity=(user,options)=>loadLiveIdentity({username:user.gy_user_code,id:user.gy_user_id},{...options,requireEmployeeId:false});
export function identityUser(identity){return {...identity.employeeProfile,gy_user_id:identity.userId,gy_user_code:identity.employeeCode,gy_emp_id:identity.employeeId,gy_user_status:identity.userStatus,accountId:identity.accountId,account:identity.accountName,gy_dept_id:identity.departmentId};}
export async function resolvePmsAuthorization(identity,{assignedRows,loadAssigned=loadAssignedAuthorizationRows,assignedOnly=false}={}) {
  assertIdentity(identity);
  const {id,accountName,mapped}=verifiedAccount({gy_acc_id:identity.accountId,gy_emp_account:identity.accountName});
  let rows;
  try { rows=assignedRows===undefined?await loadAssigned(identity):assignedRows; } catch { throw authorizationError('ASSIGNED_ACCOUNTS_UNAVAILABLE',503); }
  validateAssignedRows(rows,identity);
  const access=highestAssignedAccess(rows);
  if(access!==null) return {source:'ASSIGNED_ACCOUNTS',access,role:roles[access],assignedRows:rows};
  if(rows.length||assignedOnly) return {source:'DEFAULT_EMPLOYEE',access:null,role:'employee',assignedRows:rows};
  return {source:mapped?'KRONOS_FALLBACK':'DEFAULT_EMPLOYEE',access:mapped?.access??null,role:roles[mapped?.access]??'employee',assignedRows:[],kronosAccountId:id,kronosAccountName:accountName};
}
// Use existing assignedAccountIds claims to distinguish an explicit session from fallback.
// No JWT claim, token type, signing secret or cookie is added.
export function assertCurrentAdminAuthorization(session, resolved) {
  const ids = Array.isArray(session.assignedAccountIds)?session.assignedAccountIds.map(text).filter(Boolean):[];
  if(resolved.access===null||Number(session.adminAccess??session.admin_access)!==resolved.access||text(session.role)!==resolved.role) throw authorizationError('AUTHORIZATION_CHANGED',401);
  if(resolved.source==='KRONOS_FALLBACK'&&(ids.length||numericId(session.accountId)!==resolved.kronosAccountId)) throw authorizationError('AUTHORIZATION_CHANGED',401);
  if(resolved.source==='ASSIGNED_ACCOUNTS'){
    const current=[...new Set(resolved.assignedRows.map(r=>text(r.accountId??r.account_id)).filter(Boolean))].sort();
    if(JSON.stringify([...new Set(ids)].sort())!==JSON.stringify(current)) throw authorizationError('AUTHORIZATION_CHANGED',401);
  }
  return resolved;
}
export async function revalidateAdminSession(session,{loadIdentity=loadCurrentIdentity,resolve=resolvePmsAuthorization}={}) {
  const identity=await loadIdentity(session);
  return {...assertCurrentAdminAuthorization(session,await resolve(identity)),identity};
}
// Newly inferred roles cannot inherit unrelated account-wide role-only permissions.
// Only explicitly scoped management read endpoints are enabled for OM/TL.
const managementReads=new Set(['/api/masterdata/accounts','/api/masterdata/task-orders','/api/masterdata/ledger','/api/wfm/task-order-ledger','/api/wfm/task-order-ledger/management','/api/wfm/staffing-requirements/task-orders','/api/wfm/staffing-requirements','/api/kronos/accounts','/api/kronos/attendance-sheet']);
export function fallbackRouteAllowed(resolved,method,url) {
  if(isBodAuthorization(resolved)) return bodReportRouteAllowed(method,url);
  if(resolved.source!=='KRONOS_FALLBACK') return true;
  const path=String(url??'').split('?')[0].replace(/\/+$/,'');
  if(method==='GET'&&path==='/api/users/me') return true;
  if(method==='POST'&&['/api/users/refresh','/api/users/admin-login','/api/users/switch-to-employee'].includes(path)) return true;
  return [5,8].includes(resolved.access)&&method==='GET'&&(managementReads.has(path)||['/api/kpis/calls-report','/api/kpis/emails-report','/api/kpis/chat-report','/api/kpis/skills','/api/kpis/calls-report/skills','/api/kpis/us-visa/management-operational/occupancy'].includes(path)||path==='/api/kpis/us-visa/employee-kpi'||/^\/api\/kpis\/us-visa\/employee-kpi\/employees\/(?:SIB-)?\d{1,15}(?:\/daily-history)?$/i.test(path)||/^\/api\/kronos\/attendance-sheet\/profile-picture\/(?:SIB-)?\d{1,15}$/i.test(path));
}

// Independent FrontSteps interface grants existed before automatic role inference.
// Preserve them using a live grant and an employee-level request context, not the new admin role.
export const isFrontStepsRequest = url => String(url??'').split('?')[0].startsWith('/api/frontsteps/');
export async function loadFrontStepsInterfaceGrants(user) {
  const {pmsDb,pmsTables}=await import('../../config/db.js');
  const [rows]=await pmsDb.execute(`SELECT interface_name FROM ${pmsTables.userAccessibleInterfaces} WHERE TRIM(employee_id)=? AND LOWER(REPLACE(interface_name,' ','')) IN ('frontsteps','frontstepsaccount')`,[text(user.username)]);
  return rows.map(r=>r.interface_name);
}
export function projectIndependentFrontStepsAccess(user,grants) {
  const interfaces=Array.isArray(grants)?grants.filter(v=>['frontsteps','frontstepsaccount'].includes(name(v).replace(/ /g,''))):[];
  if(!interfaces.length) return null;
  return {...user,role:'employee',adminAccess:null,admin_access:null,assignedAccountIds:[],tokenType:'employee',accessibleInterfaces:interfaces};
}
