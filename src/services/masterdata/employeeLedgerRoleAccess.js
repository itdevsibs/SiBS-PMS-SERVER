import { managementAccess } from '../usVisa/usVisaManagementAuthorization.js';

const ROLE_CEILINGS = Object.freeze({
  5: Object.freeze(['AGENT', 'TEAM_LEADER']),
  8: Object.freeze(['AGENT']),
  9: Object.freeze(['AGENT', 'TEAM_LEADER', 'MANAGER']),
});

// A ceiling restricts ledger rows, not the user's login role or other modules.
export function getLedgerRoleAccess(user, requestedRole = '') {
  const allowedRoles = ROLE_CEILINGS[managementAccess(user)] || null;
  return { allowedRoles, denied: Boolean(allowedRoles && requestedRole && !allowedRoles.includes(requestedRole)) };
}
