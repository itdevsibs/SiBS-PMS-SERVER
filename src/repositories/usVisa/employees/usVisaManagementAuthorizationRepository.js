import { pmsDb, pmsTables } from '../../../config/db.js';
import { resolvePmsAuthorization, assertCurrentAdminAuthorization, loadCurrentIdentity } from "../../../services/auth/pmsAuthorizationService.js";

// Fresh HRIS grant and active Kronos identity on every managed request; no JWT account-list fallback.
export async function loadManagementEvidence(user, authorization) {
  const identity=authorization?.identity || await loadCurrentIdentity(user);
  const identityRows=[identity];
  const resolved=authorization || await resolvePmsAuthorization(identity);
  assertCurrentAdminAuthorization(user,resolved);
  const grantRows=(resolved?.assignedRows||[]).filter(g=>Number(g.accountId)===20);
  // Read identities independently of claimed hierarchy to catch duplicate or conflicting ledger rows.
  const [ledgerRows]=await pmsDb.query(`SELECT id,sibs_id,kronos_name,agent_name,task_order,status,organizational_role,role_review_status,
    hierarchy_sync_status,kronos_account_id,kronos_membership_status,kronos_user_status,
    team_leader_sibs_id,manager_sibs_id,us_visa_join_date,us_visa_departure_date
    FROM ${pmsTables.usVisaEmployeeLedger}`);
  return {identityRows,grantRows,ledgerRows,authorization:resolved};
}
