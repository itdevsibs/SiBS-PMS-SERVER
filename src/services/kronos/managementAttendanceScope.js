import {managementDateAllowed, managementDenied, normalizeManagementUid} from '../usVisa/usVisaManagementAuthorization.js';
import {normalizeLedgerDate} from '../masterdata/employeeLedgerEmploymentStatus.js';
export function assertManagedAttendanceAccount(account){
 if(!/^US[\s_-]*VISA$/i.test(String(account?.accountName||'').trim())||Number(account?.kronosMapping?.kronosAccountId)!==20) throw managementDenied('US_VISA_ACCOUNT_GRANT_REQUIRED');
 return account;
}
export function filterManagedAttendanceRoster(scope,roster,date){
 if(!scope||!Array.isArray(scope.assignments)||normalizeLedgerDate(date)!==date||date>scope.today) throw managementDenied('US_VISA_ATTENDANCE_DATE_DENIED');
 return roster.filter(r=>r.organizationalRole==='AGENT'&&Number(r.kronosAccountId)===20&&scope.assignments.some(a=>a.employeeUid===normalizeManagementUid(r.employeeUid)&&managementDateAllowed(scope,a,date)));
}
export function assertManagedAttendanceEmployee(scope,uid){
 if(!scope?.agentUids?.includes(normalizeManagementUid(uid)))throw managementDenied();
}
