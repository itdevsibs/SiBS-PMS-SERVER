// Authorization only. Never use legacy display-name matching or historical import scope.
import { normalizeUsVisaTaskOrderId } from '../../config/usVisaTaskOrders.js';
import { normalizeLedgerDate, todayInManila, normalizeKronosUserStatus } from '../masterdata/employeeLedgerEmploymentStatus.js';

export const MANAGEMENT_ROLES = Object.freeze({5:'OPERATIONS_MANAGER',8:'TEAM_LEADER'});
export const normalizeManagementUid = value => String(value ?? '').trim().replace(/^SIB-\s*/i,'').toUpperCase();
// Match roleMiddleware's precedence exactly so a missing/zero numeric claim cannot bypass the scope guard.
export function managementAccess(user={}) {
  const value=Number(user?.adminAccess??user?.admin_access??0);
  if (Number.isFinite(value)&&value>0) return value;
  return ({om:5,tl:8,admin:7,bod:6,wfm:9,som:10,masterdata:11,frontsteps:11})[String(user?.role||'').trim().toLowerCase()]||0;
}
export const isManagementViewer = user => Object.hasOwn(MANAGEMENT_ROLES,managementAccess(user));
export function managementDenied(code='US_VISA_SCOPE_DENIED',message='Access outside your verified US Visa management scope.') {
  return Object.assign(new Error(message),{status:403,code});
}
function activeRow(row,today) {
  const start = normalizeLedgerDate(row.us_visa_join_date), end = normalizeLedgerDate(row.us_visa_departure_date);
  return normalizeKronosUserStatus(row.kronos_user_status)===0 &&
    !['INACTIVE','RESIGNED','ATTRITED','TERMINATED','SEPARATED'].includes(String(row.status||'').trim().toUpperCase()) &&
    (!row.us_visa_join_date || (start && start<=today)) &&
    (!row.us_visa_departure_date || (end && end>=today)) &&
    row.role_review_status==='VERIFIED' && row.hierarchy_sync_status==='VERIFIED';
}
function currentAgent(row) { return row.organizational_role==='AGENT' && Number(row.kronos_account_id)===20 && row.kronos_membership_status==='CURRENT_US_VISA'; }
function currentTl(row) { return row.organizational_role==='TEAM_LEADER' && ((Number(row.kronos_account_id)===20 && row.kronos_membership_status==='CURRENT_US_VISA') || Number(row.kronos_account_id)===78); }
export function buildVerifiedManagementScope({user,identityRows,grantRows,ledgerRows,authorization,today=todayInManila()}) {
  const access=managementAccess(user), role=MANAGEMENT_ROLES[access], employeeUid=normalizeManagementUid(user?.username);
  if (!role || user?.tokenType!=='admin' || !['admin','bearer'].includes(user?.tokenSource) || !employeeUid || !user?.gy_emp_id || !user?.id) throw managementDenied('US_VISA_IDENTITY_REQUIRED');
  if (!Array.isArray(identityRows) || identityRows.length!==1 || normalizeManagementUid(identityRows[0].employeeCode)!==employeeUid || String(identityRows[0].employeeId)!==String(user.gy_emp_id) || String(identityRows[0].userId)!==String(user.id) || normalizeKronosUserStatus(identityRows[0].userStatus)!==0) throw managementDenied('US_VISA_IDENTITY_UNVERIFIED');
  // An account ID claim alone is not a role grant. Require current, matching HRIS identity and account-specific role.
  const fallback=authorization?.source==='KRONOS_FALLBACK' && authorization.access===access && Number(authorization.kronosAccountId)===(access===5?77:78) && Number(identityRows[0].accountId)===Number(authorization.kronosAccountId) && Array.isArray(authorization.assignedRows) && !authorization.assignedRows.length && Array.isArray(grantRows) && !grantRows.length;
  const explicit=Array.isArray(grantRows) && grantRows.length>0 && grantRows.every(g=>String(g.employeeId)===String(user.gy_emp_id) && normalizeManagementUid(g.employeeCode)===employeeUid && Number(g.accountId)===20 && Number(g.access)===access);
  if (!fallback && !explicit) throw managementDenied('US_VISA_ACCOUNT_GRANT_REQUIRED');
  if (authorization && authorization.access!==access) throw managementDenied('US_VISA_ACCOUNT_GRANT_REQUIRED');

  if (!Array.isArray(ledgerRows)) throw new Error('Ledger evidence unavailable');
  const byUid=new Map();
  for (const row of ledgerRows) {
    const uid=normalizeManagementUid(row.sibs_id); if (!uid) continue;
    const list=byUid.get(uid)||[]; list.push(row); byUid.set(uid,list);
  }
  const unique=[...byUid.values()].filter(rows=>rows.length===1).map(rows=>rows[0]);
  const current=unique.filter(r=>activeRow(r,today));
  const agents=current.filter(r=>currentAgent(r) && normalizeManagementUid(access===5?r.manager_sibs_id:r.team_leader_sibs_id)===employeeUid && normalizeManagementUid(r.sibs_id)!==employeeUid);
  const tls=access===5?current.filter(r=>currentTl(r) && normalizeManagementUid(r.manager_sibs_id)===employeeUid && normalizeManagementUid(r.sibs_id)!==employeeUid):[];
  // Exclude conflicting team links from OM rollups; direct manager assignment remains authoritative.
  const authorizedTlIds=new Set(tls.map(r=>normalizeManagementUid(r.sibs_id)));
  const eligibleAgents=agents.filter(r=>{
    if(access!==5) return true;
    const tlUid=normalizeManagementUid(r.team_leader_sibs_id);
    if(!tlUid) return true;
    const tlRows=byUid.get(tlUid);
    if(!tlRows) return true; // authoritative verified agent manager ID; no inferred TL ownership
    return tlRows.length===1 && currentTl(tlRows[0]) && activeRow(tlRows[0],today) && normalizeManagementUid(tlRows[0].manager_sibs_id)===employeeUid;
  });
  const assignments=eligibleAgents.map(r=>({employeeUid:normalizeManagementUid(r.sibs_id),taskOrderId:validTaskOrder(r.task_order),teamLeaderUid:access===8?employeeUid:authorizedTlIds.has(normalizeManagementUid(r.team_leader_sibs_id))?normalizeManagementUid(r.team_leader_sibs_id):null,operationsManagerUid:normalizeManagementUid(r.manager_sibs_id)||null,joinDate:normalizeLedgerDate(r.us_visa_join_date),departureDate:normalizeLedgerDate(r.us_visa_departure_date)}));
  // EOD is operational, not employee reporting. A TL's own verified ledger
  // assignment is authoritative; agents on other TOs cannot extend EOD access.
  const taskOrderIds=[...new Set([...eligibleAgents,...tls].map(r=>validTaskOrder(r.task_order)).filter(Boolean))];
  const ownTl=access===8?current.find(r=>normalizeManagementUid(r.sibs_id)===employeeUid&&currentTl(r)):null;
  const ownTlTaskOrder=ownTl?validTaskOrder(ownTl.task_order):null;
  const eodTaskOrderIds=access===8?(ownTlTaskOrder?[ownTlTaskOrder]:[]):taskOrderIds;
  return Object.freeze({role,accessValue:access,employeeUid,today,agentUids:Object.freeze(assignments.map(r=>r.employeeUid)),teamLeaderUids:Object.freeze(access===8?[employeeUid]:[...authorizedTlIds]),teamLeaderOptions:Object.freeze(tls.map(r=>Object.freeze({uid:normalizeManagementUid(r.sibs_id),name:String(r.kronos_name||r.agent_name||'').trim()||null}))),operationsManagerUids:Object.freeze(access===5?[employeeUid]:[]),ledgerIds:Object.freeze([...eligibleAgents,...tls].map(r=>r.id)),taskOrderIds:Object.freeze(taskOrderIds),eodTaskOrderIds:Object.freeze(eodTaskOrderIds),assignments:Object.freeze(assignments.map(Object.freeze))});
}
export function validTaskOrder(value) {
  const text=String(value??'').trim().toUpperCase();
  const matches=[...new Set([...text.matchAll(/\bTO\s*(\d+)\b/g)].map(m=>Number(m[1])))];
  if(matches.length!==1 || !Number.isSafeInteger(matches[0]) || matches[0]<1 || /#(?:REF!|N\/A|VALUE!)/.test(text)) return null;
  const id=normalizeUsVisaTaskOrderId(text);
  return /^TO\d+$/.test(id||'')?id:null;
}
export function assertManagementTaskOrder(scope,value) { const id=validTaskOrder(value); if (!id || !scope.taskOrderIds.includes(id)) throw managementDenied('TASK_ORDER_OUT_OF_SCOPE'); return id; }
export function assertManagementCurrentDay(scope,query={}) {
  // Never authorize a date range from a current hierarchy snapshot. Explicit single-day custom query only.
  const from=query.dateFrom??query.from, to=query.dateTo??query.to;
  if (query.period!=='custom' || from!==scope.today || to!==scope.today || (query.dateFrom!==undefined&&query.from!==undefined&&query.dateFrom!==query.from) || (query.dateTo!==undefined&&query.to!==undefined&&query.dateTo!==query.to) || query.referenceDate || query.reference) throw managementDenied('US_VISA_HISTORICAL_SCOPE_UNVERIFIED','Only an explicit current-day report is authorized until historical hierarchy policy is approved.');
}
export async function resolveVerifiedUsVisaManagementScope(user,{loadEvidence,authorization,now=new Date()}={}) {
  if (!isManagementViewer(user) || user?.tokenType!=='admin' || !['admin','bearer'].includes(user?.tokenSource) || !user?.username || !user?.gy_emp_id || !user?.id) throw managementDenied('US_VISA_IDENTITY_REQUIRED');
  const loader=loadEvidence || (await import('../../repositories/usVisa/employees/usVisaManagementAuthorizationRepository.js')).loadManagementEvidence;
  const evidence=await loader(user,authorization);
  return buildVerifiedManagementScope({...evidence,user,today:todayInManila(now)});
}

// Current-team coaching policy: only the verified current roster, never a past manager or legacy name match.
export function managementDateAllowed(scope, assignment, date) {
  if (!assignment || !scope.agentUids.includes(assignment.employeeUid) || normalizeLedgerDate(date)!==date || date>scope.today) return false;
  if (assignment.departureDate && date>assignment.departureDate) return false;
  return date===scope.today ? !assignment.joinDate || assignment.joinDate<=date : Boolean(assignment.joinDate && assignment.joinDate<=date);
}
export function managementMonthAllowed(scope, assignment, month) {
  const start=month+'-01';
  return Boolean(assignment?.joinDate && assignment.joinDate.slice(0,7)<=month && normalizeLedgerDate(start)===start && start<=scope.today && managementDateAllowed(scope,assignment,assignment.joinDate>start?assignment.joinDate:start));
}

// Current roster count, not attendance or required staffing coverage.
export function currentManagedAgentCount(scope,taskOrderId){
  assertManagementTaskOrder(scope,taskOrderId);
  return new Set(scope.assignments.filter(a=>a.taskOrderId===taskOrderId&&scope.agentUids.includes(a.employeeUid)).map(a=>a.employeeUid)).size;
}
