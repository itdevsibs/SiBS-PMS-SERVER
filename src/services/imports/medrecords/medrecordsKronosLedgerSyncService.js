import crypto from 'node:crypto';
import { fetchKronosLedgerCollections } from '../../../repositories/kronos/kronosEmployeeLedgerRepository.js';
import {
  createHierarchyIndexes,
  resolveEmployeeHierarchy,
  resolveKronosUserStatus,
  normalizeEmployeeCode,
} from '../../masterdata/usVisaLedgerHierarchy.js';
import {
  normalizeLedgerDate,
  getLedgerEmploymentStatus,
  calculateLedgerTenurity,
} from '../../masterdata/employeeLedgerEmploymentStatus.js';
import { MedRecordsError } from './medrecordsErrors.js';

const PREVIEW_TTL_MS = 5 * 60 * 1000;
const MAX_PREVIEWS = 10;

function safeKronosError(err) {
  const failure = new MedRecordsError('KRONOS_UNAVAILABLE', 503);
  failure.causeCode = err?.code || null;
  return failure;
}

function baselineFingerprint(rows) {
  const canonical = (rows || []).map((r) => [
    String(r.id),
    r.mapping_status,
    r.kronos_employee_id ?? null,
    r.sibs_id ?? null,
    r.effective_from ?? null,
    r.effective_to ?? null,
    r.kronos_membership_status ?? null,
    r.hierarchy_sync_status ?? null,
  ]);
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

function resolveMedRecordsRole(employee, indexes) {
  const empType = Number(employee?.gy_emp_type ?? 0);
  const code = normalizeEmployeeCode(employee?.gy_emp_code);
  const directReports = indexes?.directReportCounts?.get(code) || 0;
  if (empType === 3 && directReports > 0) return 'TEAM_LEADER';
  if (empType === 2) return 'MANAGER';
  return 'AGENT';
}

function resolveSiteLabel(employee) {
  const loc = employee?.gy_assignedloc;
  if (loc === null || loc === undefined || loc === '') return null;
  return String(loc);
}

export function buildMedRecordsSyncPlan({ accountId, employees, users, existingRows }) {
  const indexes = createHierarchyIndexes(employees || [], users || [], []);
  const byKronosId = new Map();
  const medrecordsEmployees = [];

  for (const emp of employees || []) {
    if (emp?.gy_emp_id != null) {
      byKronosId.set(Number(emp.gy_emp_id), emp);
    }
    if (Number(emp?.gy_acc_id) === Number(accountId)) {
      medrecordsEmployees.push(emp);
    }
  }

  const matchedKronosIds = new Set();
  const updates = [];
  const unchanged = [];
  const unmappedRows = [];

  for (const row of existingRows || []) {
    if (row.mapping_status !== 'MATCHED') {
      unmappedRows.push({
        id: String(row.id),
        agentName: row.agent_name,
        mappingStatus: row.mapping_status,
        effectiveFrom: row.effective_from,
        effectiveTo: row.effective_to,
      });
      continue;
    }

    const empId = Number(row.kronos_employee_id);
    matchedKronosIds.add(empId);
    const emp = byKronosId.get(empId) || null;
    if (!emp) {
      updates.push({
        id: String(row.id),
        sibsId: row.sibs_id ?? null,
        kronosName: row.kronos_name ?? null,
        site: row.site ?? null,
        status: row.status ?? 'Needs Verification',
        accountJoinDate: null,
        organizationalRole: row.organizational_role ?? null,
        supervisorUserId: row.supervisor_user_id ?? null,
        supervisorSibsId: row.supervisor_sibs_id ?? null,
        teamLeader: row.team_leader ?? null,
        teamLeaderSibsId: row.team_leader_sibs_id ?? null,
        manager: row.manager ?? null,
        managerSibsId: row.manager_sibs_id ?? null,
        seniorManager: row.senior_manager ?? null,
        seniorManagerSibsId: row.senior_manager_sibs_id ?? null,
        kronosMembershipStatus: 'NOT_FOUND',
        hierarchySyncStatus: 'UNRESOLVED',
        kronosUserStatus: row.kronos_user_status ?? null,
      });
      continue;
    }

    const userStatusInfo = resolveKronosUserStatus(emp, indexes);
    const hierarchy = resolveEmployeeHierarchy(emp, indexes, { maxDepth: 25 });
    const membershipStatus = Number(emp.gy_acc_id) === Number(accountId) ? 'CURRENT_MEDRECORDS' : 'OTHER_ACCOUNT';
    const joinDate = membershipStatus === 'CURRENT_MEDRECORDS' ? normalizeLedgerDate(emp.gy_accjoin) : null;
    const sibsId = emp.gy_emp_code ? String(emp.gy_emp_code).trim() : null;
    const kronosName = emp.gy_emp_fullname ? String(emp.gy_emp_fullname).trim() : null;
    const status = getLedgerEmploymentStatus({
      kronosUserStatus: userStatusInfo.value ?? null,
      departureDate: row.account_departure_date ?? null,
    });

    const candidate = {
      id: String(row.id),
      sibsId,
      kronosName,
      site: resolveSiteLabel(emp),
      status,
      // Never infer account_departure_date from gy_last_working_day without explicit evidence.
      accountJoinDate: joinDate,
      organizationalRole: resolveMedRecordsRole(emp, indexes),
      supervisorUserId: emp.gy_emp_supervisor != null ? Number(emp.gy_emp_supervisor) : null,
      supervisorSibsId: hierarchy.directSupervisorCode ?? null,
      teamLeader: hierarchy.teamLeader?.name ?? null,
      teamLeaderSibsId: hierarchy.teamLeader?.sibsId ?? null,
      manager: hierarchy.manager?.name ?? null,
      managerSibsId: hierarchy.manager?.sibsId ?? null,
      seniorManager: hierarchy.seniorManager?.name ?? null,
      seniorManagerSibsId: hierarchy.seniorManager?.sibsId ?? null,
      kronosMembershipStatus: membershipStatus,
      hierarchySyncStatus: hierarchy.status,
      kronosUserStatus: userStatusInfo.value ?? null,
    };

    const existingJoinDate = normalizeLedgerDate(row.account_join_date);
    const changed =
      candidate.sibsId !== (row.sibs_id ?? null) ||
      candidate.kronosName !== (row.kronos_name ?? null) ||
      candidate.site !== (row.site ?? null) ||
      candidate.status !== (row.status ?? null) ||
      (candidate.accountJoinDate && !existingJoinDate) ||
      candidate.organizationalRole !== (row.organizational_role ?? null) ||
      candidate.supervisorUserId !== (row.supervisor_user_id != null ? Number(row.supervisor_user_id) : null) ||
      candidate.supervisorSibsId !== (row.supervisor_sibs_id ?? null) ||
      candidate.teamLeader !== (row.team_leader ?? null) ||
      candidate.teamLeaderSibsId !== (row.team_leader_sibs_id ?? null) ||
      candidate.manager !== (row.manager ?? null) ||
      candidate.managerSibsId !== (row.manager_sibs_id ?? null) ||
      candidate.seniorManager !== (row.senior_manager ?? null) ||
      candidate.seniorManagerSibsId !== (row.senior_manager_sibs_id ?? null) ||
      candidate.kronosMembershipStatus !== (row.kronos_membership_status ?? null) ||
      candidate.hierarchySyncStatus !== (row.hierarchy_sync_status ?? null) ||
      candidate.kronosUserStatus !== (row.kronos_user_status != null ? Number(row.kronos_user_status) : null);

    if (changed) updates.push(candidate);
    else unchanged.push(String(row.id));
  }

  // Roster-only Kronos Account 68 employees: exposed read-only, never fabricated as agent_name rows.
  const rosterOnlyEmployees = medrecordsEmployees
    .filter((emp) => !matchedKronosIds.has(Number(emp.gy_emp_id)))
    .map((emp) => {
      const userStatusInfo = resolveKronosUserStatus(emp, indexes);
      const hierarchy = resolveEmployeeHierarchy(emp, indexes, { maxDepth: 25 });
      const accountJoinDate = normalizeLedgerDate(emp.gy_accjoin);
      return {
        kronosEmployeeId: Number(emp.gy_emp_id),
        sibsId: emp.gy_emp_code ? String(emp.gy_emp_code).trim() : null,
        kronosName: emp.gy_emp_fullname ? String(emp.gy_emp_fullname).trim() : null,
        site: resolveSiteLabel(emp),
        status: getLedgerEmploymentStatus({ kronosUserStatus: userStatusInfo.value ?? null }),
        accountJoinDate,
        tenurity: calculateLedgerTenurity({ joinDate: accountJoinDate }),
        organizationalRole: resolveMedRecordsRole(emp, indexes),
        teamLeader: hierarchy.teamLeader?.name ?? null,
        manager: hierarchy.manager?.name ?? null,
        seniorManager: hierarchy.seniorManager?.name ?? null,
        kronosMembershipStatus: 'CURRENT_MEDRECORDS',
        hierarchySyncStatus: hierarchy.status,
        kronosUserStatus: userStatusInfo.value ?? null,
        mappingStatus: 'UNLINKED_ROSTER_ONLY',
      };
    });

  return {
    updates,
    unchangedCount: unchanged.length,
    unmappedRows,
    rosterOnlyEmployees,
  };
}

export function createMedRecordsKronosLedgerSyncService({
  ledgerRepo,
  fetchCollections = fetchKronosLedgerCollections,
}) {
  const previews = new Map();

  function pruneExpired() {
    const now = Date.now();
    for (const [token, entry] of previews.entries()) {
      if (entry.expiresAt <= now) previews.delete(token);
    }
    while (previews.size >= MAX_PREVIEWS) {
      const oldest = previews.keys().next().value;
      previews.delete(oldest);
    }
  }

  return {
    async previewSync(conn, scope) {
      const existingRows = await ledgerRepo.listAllForScope(conn, scope);
      let collections;
      try {
        collections = await fetchCollections();
      } catch (err) {
        throw safeKronosError(err);
      }

      const plan = buildMedRecordsSyncPlan({
        accountId: scope.accountId,
        employees: collections.employees,
        users: collections.users,
        existingRows,
      });

      pruneExpired();
      const previewToken = crypto.randomUUID();
      const fingerprint = baselineFingerprint(existingRows);
      previews.set(previewToken, {
        accountId: scope.accountId,
        sourceTenant: scope.sourceTenant,
        actorId: scope.actorId,
        fingerprint,
        updates: plan.updates,
        expiresAt: Date.now() + PREVIEW_TTL_MS,
      });

      return {
        previewToken,
        baselineFingerprint: fingerprint,
        updatesCount: plan.updates.length,
        unchangedCount: plan.unchangedCount,
        unmappedCount: plan.unmappedRows.length,
        rosterOnlyCount: plan.rosterOnlyEmployees.length,
        updates: plan.updates,
        rosterOnlyEmployees: plan.rosterOnlyEmployees,
        unmappedRows: plan.unmappedRows,
      };
    },

    async applySync(conn, scope, previewToken) {
      pruneExpired();
      const entry = previews.get(String(previewToken || ''));
      if (
        !entry ||
        entry.accountId !== scope.accountId ||
        entry.sourceTenant !== scope.sourceTenant ||
        entry.actorId !== scope.actorId
      ) {
        throw new MedRecordsError('INVALID_SYNC_PREVIEW', 400);
      }

      await conn.beginTransaction();
      try {
        const currentRows = await ledgerRepo.listAllForScope(conn, scope, { forUpdate: true });
        if (baselineFingerprint(currentRows) !== entry.fingerprint) {
          throw new MedRecordsError('KRONOS_SYNC_STALE', 409);
        }
        const appliedCount = await ledgerRepo.applySyncUpdates(conn, scope, entry.updates);
        await conn.commit();
        previews.delete(String(previewToken));
        return { appliedCount };
      } catch (err) {
        await conn.rollback().catch(() => {});
        throw err;
      }
    },

    async getRoster(conn, scope) {
      const rows = await ledgerRepo.listAllForScope(conn, scope);
      const summary = await ledgerRepo.summarizeScope(conn, scope);
      let kronosStatus = 'AVAILABLE';
      let rosterOnlyEmployees = [];

      try {
        const collections = await fetchCollections();
        const plan = buildMedRecordsSyncPlan({
          accountId: scope.accountId,
          employees: collections.employees,
          users: collections.users,
          existingRows: rows,
        });
        rosterOnlyEmployees = plan.rosterOnlyEmployees;
      } catch {
        kronosStatus = 'UNAVAILABLE';
      }

      return {
        summary,
        kronosStatus,
        mappingRows: rows,
        rosterOnlyEmployees,
      };
    },
  };
}
