// Phase 7B: read-only runtime adapter; no schema or persistent result dependency.
import { createEmployeeKpiSourceRepository } from './employeeKpiSourceRepository.js';

export function createEmployeeKpiReportRepository(conn, tables, emailVersionsTable) {
  const source = createEmployeeKpiSourceRepository(conn, tables, emailVersionsTable);
  return {
    ...source,
    async populationCandidates({from, last}) {
      const [rows] = await conn.query(`SELECT l.sibs_id, l.task_order AS task_order_raw, l.kronos_name, l.agent_name,
        l.organizational_role, l.role_review_status, l.kronos_membership_status,
        l.kronos_account_id, l.kronos_employee_id, l.kronos_user_status,
        l.us_visa_join_date, l.us_visa_departure_date
        FROM ${tables.usVisaEmployeeLedger} l
        WHERE l.organizational_role = 'AGENT'
        AND (l.us_visa_join_date IS NULL OR l.us_visa_join_date <= ?)
        AND (l.us_visa_departure_date IS NULL OR l.us_visa_departure_date >= ?)
        ORDER BY l.sibs_id, l.id`, [last, from]);
      return rows;
    }
  };
}

// One consistent snapshot for discovery, roster and all Phase 2 reads.
// Release the connection before requesting Kronos; never end shared pools here.
export async function withEmployeeKpiReadSnapshot(pool, tables, emailVersionsTable, work) {
  const conn = await pool.getConnection();
  let safeToRelease = true;
  let transactionStarted = false;
  try {
    await conn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await conn.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
    transactionStarted = true;
    return await work(createEmployeeKpiReportRepository(conn, tables, emailVersionsTable));
  } finally {
    try { await conn.rollback(); }
    catch (error) { safeToRelease = false; conn.destroy(); throw error; }
    finally {
      if (safeToRelease) {
        // Failed setup can leave session/next-transaction settings uncertain.
        if (transactionStarted) conn.release();
        else conn.destroy();
      }
    }
  }
}
