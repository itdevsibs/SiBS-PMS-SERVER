import crypto from 'node:crypto';
import { medRecordsTable, scopeParams } from './medrecordsSql.js';
import { validateScope } from '../../services/imports/medrecords/medrecordsValidation.js';
import { MedRecordsError } from '../../services/imports/medrecords/medrecordsErrors.js';

function parseJsonColumn(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function hydrateConfigRow(row) {
  if (!row) return null;
  return {
    ...row,
    config_json: parseJsonColumn(row.config_json),
  };
}

/**
 * Transactional repository for MedRecords versioned reporting configurations and audits.
 * Uses scope-level MySQL advisory locks (GET_LOCK) and row-level FOR UPDATE locks
 * to serialize lifecycle transitions even when zero ACTIVE rows exist.
 */
export function createMedRecordsConfigRepository({ databaseName = 'pms_db' } = {}) {
  const configsTable = medRecordsTable(databaseName, 'medrecords_reporting_configs');
  const auditsTable = medRecordsTable(databaseName, 'medrecords_reporting_config_audits');

  const lockName = (scope) =>
    'medrecords:cfg:' +
    crypto.createHash('sha256').update(JSON.stringify([scope.accountId, scope.sourceTenant])).digest('hex').slice(0, 44);

  async function withScopeLock(pool, scope, fn) {
    const conn = await pool.getConnection();
    let locked = false;
    try {
      const [[lockRow]] = await conn.query('SELECT GET_LOCK(?, 10) AS acquired', [lockName(scope)]);
      if (Number(lockRow?.acquired) !== 1) {
        throw new MedRecordsError('CONFIG_LOCK_TIMEOUT', 409);
      }
      locked = true;
      return await fn(conn);
    } finally {
      try {
        if (locked) await conn.query('SELECT RELEASE_LOCK(?) AS released', [lockName(scope)]);
        conn.release();
      } catch {
        conn.destroy();
      }
    }
  }

  async function insertAuditLog(conn, {
    scope,
    configId,
    action,
    previousState = null,
    newState,
    changeReason = null,
    approvalEvidenceRef = null,
    performedBy,
    performedRole,
  }) {
    const [sAcc, sTenant] = scopeParams(scope);
    const [res] = await conn.query(
      `
      INSERT INTO ${auditsTable}
        (account_id, source_tenant, config_id, action, previous_state_json, new_state_json, change_reason, approval_evidence_ref, performed_by, performed_role)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        sAcc,
        sTenant,
        configId,
        action,
        previousState ? JSON.stringify(previousState) : null,
        JSON.stringify(newState),
        changeReason,
        approvalEvidenceRef,
        performedBy,
        String(performedRole),
      ],
    );
    return res.insertId;
  }

  return {
    async getConfigById(conn, scope, id) {
      const [sAcc, sTenant] = scopeParams(scope);
      const [rows] = await conn.query(
        `SELECT * FROM ${configsTable} WHERE account_id = ? AND source_tenant = ? AND id = ? LIMIT 1`,
        [sAcc, sTenant, id],
      );
      return hydrateConfigRow(rows[0] || null);
    },

    async listConfigs(conn, scope, { status = null, limit = 50 } = {}) {
      const [sAcc, sTenant] = scopeParams(scope);
      const params = [sAcc, sTenant];
      let where = 'WHERE account_id = ? AND source_tenant = ?';
      if (status) {
        where += ' AND status = ?';
        params.push(status);
      }
      params.push(Number(limit));
      const [rows] = await conn.query(
        `SELECT * FROM ${configsTable} ${where} ORDER BY config_version DESC, id DESC LIMIT ?`,
        params,
      );
      return rows.map(hydrateConfigRow);
    },

    async listAudits(conn, scope, configId = null) {
      const [sAcc, sTenant] = scopeParams(scope);
      const params = [sAcc, sTenant];
      let where = 'WHERE account_id = ? AND source_tenant = ?';
      if (configId !== null && configId !== undefined) {
        where += ' AND config_id = ?';
        params.push(configId);
      }
      const [rows] = await conn.query(
        `SELECT * FROM ${auditsTable} ${where} ORDER BY id DESC`,
        params,
      );
      return rows.map((r) => ({
        ...r,
        previous_state_json: parseJsonColumn(r.previous_state_json),
        new_state_json: parseJsonColumn(r.new_state_json),
      }));
    },

    async getActiveConfigForDate(conn, scope, targetDate) {
      const [sAcc, sTenant] = scopeParams(scope);
      const [rows] = await conn.query(
        `
        SELECT * FROM ${configsTable}
        WHERE account_id = ?
          AND source_tenant = ?
          AND is_active = 1
          AND status = 'ACTIVE'
          AND effective_from <= ?
          AND (effective_to IS NULL OR effective_to > ?)
        ORDER BY effective_from DESC, config_version DESC, id DESC
        LIMIT 1
        `,
        [sAcc, sTenant, targetDate, targetDate],
      );
      return hydrateConfigRow(rows[0] || null);
    },

    async findEffectiveConfigsInRange(conn, scope, { startDate, endDateExclusive }) {
      const [sAcc, sTenant] = scopeParams(scope);
      const [rows] = await conn.query(
        `
        SELECT * FROM ${configsTable}
        WHERE account_id = ?
          AND source_tenant = ?
          AND status IN ('ACTIVE', 'SUPERSEDED')
          AND activated_at IS NOT NULL
          AND effective_from < ?
          AND (effective_to IS NULL OR effective_to > ?)
        ORDER BY effective_from ASC, is_active DESC, config_version DESC, id DESC
        `,
        [sAcc, sTenant, endDateExclusive, startDate],
      );
      return rows.map(hydrateConfigRow);
    },

    async createDraftTransaction(pool, scope, draftData, { actorId, actorRole }) {
      const validated = validateScope(scope);
      const [sAcc, sTenant] = scopeParams(validated);
      return withScopeLock(pool, validated, async (conn) => {
        await conn.beginTransaction();
        try {
          const [[verRow]] = await conn.query(
            `SELECT COALESCE(MAX(config_version), 0) + 1 AS next_ver FROM ${configsTable} WHERE account_id = ? AND source_tenant = ? FOR UPDATE`,
            [sAcc, sTenant],
          );
          const nextVer = Number(verRow.next_ver);
          const [ins] = await conn.query(
            `
            INSERT INTO ${configsTable}
              (account_id, source_tenant, config_version, status, effective_from, effective_to, is_active,
               source_timezone, source_timezone_status, reporting_timezone, reporting_cutoff_hour, reporting_cutoff_minute,
               week_start, config_json, config_fingerprint, change_reason, created_by)
            VALUES (?, ?, ?, 'DRAFT', ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `,
            [
              sAcc,
              sTenant,
              nextVer,
              draftData.effective_from,
              draftData.effective_to ?? null,
              draftData.source_timezone ?? null,
              draftData.source_timezone_status,
              draftData.reporting_timezone ?? null,
              draftData.reporting_cutoff_hour,
              draftData.reporting_cutoff_minute,
              draftData.week_start,
              JSON.stringify(draftData.config_json),
              draftData.config_fingerprint,
              draftData.change_reason ?? null,
              actorId,
            ],
          );
          const created = await this.getConfigById(conn, validated, ins.insertId);
          await insertAuditLog(conn, {
            scope: validated,
            configId: created.id,
            action: 'CREATE_DRAFT',
            previousState: null,
            newState: created,
            changeReason: draftData.change_reason ?? null,
            performedBy: actorId,
            performedRole: actorRole,
          });
          await conn.commit();
          return created;
        } catch (err) {
          await conn.rollback().catch(() => {});
          throw err;
        }
      });
    },

    async updateDraftTransaction(pool, scope, id, patchData, { actorId, actorRole }) {
      const validated = validateScope(scope);
      const [sAcc, sTenant] = scopeParams(validated);
      return withScopeLock(pool, validated, async (conn) => {
        await conn.beginTransaction();
        try {
          const [rows] = await conn.query(
            `SELECT * FROM ${configsTable} WHERE account_id = ? AND source_tenant = ? AND id = ? FOR UPDATE`,
            [sAcc, sTenant, id],
          );
          const existing = hydrateConfigRow(rows[0] || null);
          if (!existing) throw new MedRecordsError('CONFIG_NOT_FOUND', 404);
          if (existing.status !== 'DRAFT') throw new MedRecordsError('CONFIG_NOT_EDITABLE', 409);

          await conn.query(
            `
            UPDATE ${configsTable}
            SET effective_from = ?, effective_to = ?, source_timezone = ?, source_timezone_status = ?,
                reporting_timezone = ?, reporting_cutoff_hour = ?, reporting_cutoff_minute = ?,
                week_start = ?, config_json = ?, config_fingerprint = ?, change_reason = ?
            WHERE account_id = ? AND source_tenant = ? AND id = ?
            `,
            [
              patchData.effective_from,
              patchData.effective_to ?? null,
              patchData.source_timezone ?? null,
              patchData.source_timezone_status,
              patchData.reporting_timezone ?? null,
              patchData.reporting_cutoff_hour,
              patchData.reporting_cutoff_minute,
              patchData.week_start,
              JSON.stringify(patchData.config_json),
              patchData.config_fingerprint,
              patchData.change_reason ?? existing.change_reason,
              sAcc,
              sTenant,
              id,
            ],
          );
          const updated = await this.getConfigById(conn, validated, id);
          await insertAuditLog(conn, {
            scope: validated,
            configId: id,
            action: 'UPDATE_DRAFT',
            previousState: existing,
            newState: updated,
            changeReason: patchData.change_reason ?? null,
            performedBy: actorId,
            performedRole: actorRole,
          });
          await conn.commit();
          return updated;
        } catch (err) {
          await conn.rollback().catch(() => {});
          throw err;
        }
      });
    },

    async approveConfigTransaction(pool, scope, id, { approvedBy, approverRole, approvalEvidenceRef, changeReason = null }) {
      const validated = validateScope(scope);
      const [sAcc, sTenant] = scopeParams(validated);
      return withScopeLock(pool, validated, async (conn) => {
        await conn.beginTransaction();
        try {
          const [rows] = await conn.query(
            `SELECT * FROM ${configsTable} WHERE account_id = ? AND source_tenant = ? AND id = ? FOR UPDATE`,
            [sAcc, sTenant, id],
          );
          const existing = hydrateConfigRow(rows[0] || null);
          if (!existing) throw new MedRecordsError('CONFIG_NOT_FOUND', 404);
          if (existing.status !== 'DRAFT') throw new MedRecordsError('CONFIG_APPROVAL_INVALID_STATE', 409);

          const [authorAudits] = await conn.query(
            `
            SELECT DISTINCT performed_by
            FROM ${auditsTable}
            WHERE account_id = ? AND source_tenant = ? AND config_id = ?
              AND action IN ('CREATE_DRAFT', 'UPDATE_DRAFT')
            `,
            [sAcc, sTenant, id],
          );
          const normalizedApprover = String(approvedBy).trim().toLowerCase();
          const contributors = new Set([
            String(existing.created_by || '').trim().toLowerCase(),
            ...authorAudits.map((a) => String(a.performed_by || '').trim().toLowerCase()),
          ]);
          if (contributors.has(normalizedApprover)) {
            throw new MedRecordsError('SEPARATION_OF_DUTIES_VIOLATION', 403);
          }

          await conn.query(
            `
            UPDATE ${configsTable}
            SET status = 'APPROVED', approved_by = ?, approved_at = NOW(), approval_evidence_ref = ?
            WHERE account_id = ? AND source_tenant = ? AND id = ?
            `,
            [approvedBy, approvalEvidenceRef, sAcc, sTenant, id],
          );
          const approved = await this.getConfigById(conn, validated, id);
          await insertAuditLog(conn, {
            scope: validated,
            configId: id,
            action: 'APPROVE',
            previousState: existing,
            newState: approved,
            changeReason,
            approvalEvidenceRef,
            performedBy: approvedBy,
            performedRole: approverRole,
          });
          await conn.commit();
          return approved;
        } catch (err) {
          await conn.rollback().catch(() => {});
          throw err;
        }
      });
    },

    async activateConfigTransaction(pool, scope, id, { activatedBy, activatorRole, changeReason = null, verifyFingerprint = null }) {
      const validated = validateScope(scope);
      const [sAcc, sTenant] = scopeParams(validated);
      return withScopeLock(pool, validated, async (conn) => {
        await conn.beginTransaction();
        try {
          const [rows] = await conn.query(
            `SELECT * FROM ${configsTable} WHERE account_id = ? AND source_tenant = ? AND id = ? FOR UPDATE`,
            [sAcc, sTenant, id],
          );
          const target = hydrateConfigRow(rows[0] || null);
          if (!target) throw new MedRecordsError('CONFIG_NOT_FOUND', 404);
          if (target.status !== 'APPROVED' || !target.approved_by || !target.approval_evidence_ref) {
            throw new MedRecordsError('CONFIG_MUST_BE_APPROVED_BEFORE_ACTIVATION', 409);
          }
          if (typeof verifyFingerprint === 'function' && !verifyFingerprint(target)) {
            throw new MedRecordsError('CONFIG_FINGERPRINT_MISMATCH', 409);
          }

          const targetEnd = target.effective_to || '9999-12-31';
          const [overlapping] = await conn.query(
            `
            SELECT * FROM ${configsTable}
            WHERE account_id = ?
              AND source_tenant = ?
              AND is_active = 1
              AND id <> ?
              AND effective_from < ?
              AND (effective_to IS NULL OR effective_to > ?)
            FOR UPDATE
            `,
            [sAcc, sTenant, id, targetEnd, target.effective_from],
          );

          for (const prev of overlapping) {
            const prevHydrated = hydrateConfigRow(prev);
            await conn.query(
              `
              UPDATE ${configsTable}
              SET status = 'SUPERSEDED', is_active = 0, superseded_by_id = ?, superseded_at = NOW()
              WHERE account_id = ? AND source_tenant = ? AND id = ?
              `,
              [id, sAcc, sTenant, prev.id],
            );
            const afterSupersede = await this.getConfigById(conn, validated, prev.id);
            await insertAuditLog(conn, {
              scope: validated,
              configId: prev.id,
              action: 'SUPERSEDE',
              previousState: prevHydrated,
              newState: afterSupersede,
              changeReason: changeReason || `Superseded by config_version=${target.config_version}`,
              performedBy: activatedBy,
              performedRole: activatorRole,
            });
          }

          await conn.query(
            `
            UPDATE ${configsTable}
            SET status = 'ACTIVE', is_active = 1, activated_by = ?, activated_at = NOW()
            WHERE account_id = ? AND source_tenant = ? AND id = ?
            `,
            [activatedBy, sAcc, sTenant, id],
          );
          const activated = await this.getConfigById(conn, validated, id);
          await insertAuditLog(conn, {
            scope: validated,
            configId: id,
            action: 'ACTIVATE',
            previousState: target,
            newState: activated,
            changeReason,
            approvalEvidenceRef: target.approval_evidence_ref,
            performedBy: activatedBy,
            performedRole: activatorRole,
          });
          await conn.commit();
          return { activated, supersededIds: overlapping.map((o) => o.id) };
        } catch (err) {
          await conn.rollback().catch(() => {});
          throw err;
        }
      });
    },
  };
}
