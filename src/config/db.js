// Configures Kronos and PMS database pools and table helpers.
import mysql from "mysql2/promise";
import dotenv from "dotenv";

dotenv.config();

const DB_TIMEZONE = "+08:00";

const REQUIRED_DB_ENV_VARS = [
  // DB1 - Kronos
  "DB1_HOST",
  "DB1_USER",
  "DB1_PASSWORD",
  "DB1_NAME",

  // DB2 - PMS
  "DB2_HOST",
  "DB2_USER",
  "DB2_PASSWORD",
  "DB2_NAME",

  // DB3 - HRIS
  "DB3_HOST",
  "DB3_USER",
  "DB3_PASSWORD",
  "DB3_NAME",
];

const SKIP_DB_CHECK = process.env.SKIP_DB_CHECK === "true";

const missingDbEnvVars = REQUIRED_DB_ENV_VARS.filter(
  (envVar) => !process.env[envVar],
);

if (missingDbEnvVars.length > 0 && !SKIP_DB_CHECK) {
  throw new Error(
    `Missing required database env vars: ${missingDbEnvVars.join(", ")}`,
  );
}

// ============================================================
// DATABASE NAMES
// ============================================================

export const KRONOS_DB_NAME = process.env.DB1_NAME || "kronos_testdb";
export const PMS_DB_NAME = process.env.DB2_NAME || "pms_db";
export const HRIS_DB_NAME = process.env.DB3_NAME || "hris_db";

// ============================================================
// DATABASE POOL CREATOR
// ============================================================

function createDbPool({
  host,
  port,
  user,
  password,
  database,
  ssl = false,
}) {
  return mysql.createPool({
    host,
    port: Number(port || 3306),
    user,
    password,
    database,

    waitForConnections: true,
    connectionLimit: 10, 
    queueLimit: 0,

    connectTimeout: 10000,

    timezone: "+00:00",
    dateStrings: true,

    ssl: ssl
      ? {
        rejectUnauthorized: false,
      }
      : undefined,
  });
}

// ============================================================
// SQL IDENTIFIER UTILITIES
// ============================================================

function cleanSqlIdentifier(value) {
  return String(value || "").replace(/[^a-zA-Z0-9_]/g, "");
}

export function dbTable(databaseName, tableName) {
  const safeDatabaseName = cleanSqlIdentifier(databaseName);
  const safeTableName = cleanSqlIdentifier(tableName);

  if (!safeDatabaseName || !safeTableName) {
    throw new Error("Invalid database or table name.");
  }

  return `\`${safeDatabaseName}\`.\`${safeTableName}\``;
}

// ============================================================
// KRONOS TABLES
// Authentication / employee master data
// ============================================================

export const kronosTables = {
  employee: dbTable(KRONOS_DB_NAME, "gy_employee"),
  user: dbTable(KRONOS_DB_NAME, "gy_user"),
  accounts: dbTable(KRONOS_DB_NAME, "gy_accounts"),
  department: dbTable(KRONOS_DB_NAME, "gy_department"),
  schedule: dbTable(KRONOS_DB_NAME, "gy_schedule"),
  tracker: dbTable(KRONOS_DB_NAME, "gy_tracker"),
  scheduleEscalate: dbTable(KRONOS_DB_NAME, "gy_schedule_escalate"),
};

// ============================================================
// PMS TABLES
// PMS-specific application data only
// ============================================================

export const pmsTables = {
  sample: dbTable(PMS_DB_NAME, "sample"),
  usVisaImportProfiles: dbTable(PMS_DB_NAME, "us_visa_import_profiles"),
  usVisaImportBatches: dbTable(PMS_DB_NAME, "us_visa_import_batches"),
  usVisaRawImportRows: dbTable(PMS_DB_NAME, "us_visa_raw_import_rows"),
  usVisaImportErrors: dbTable(PMS_DB_NAME, "us_visa_import_errors"),
  usVisaEmployeeMappingResolutions: dbTable(PMS_DB_NAME, "us_visa_employee_mapping_resolutions"),
  // Canonical queue-level Skill Statistics rows (kept separate from Calls EOD).
  usVisaRawSkillStatistics: dbTable(PMS_DB_NAME, "us_visa_raw_skill_statistics"),
  // Documented Microsoft Dynamics call logs used for WoW call AHT.
  usVisaRawDocumentedCalls: dbTable(PMS_DB_NAME, "us_visa_raw_documented_calls"),
  // Canonical Call Report (EOD) rows.
  usVisaRawCalls: dbTable(
    PMS_DB_NAME,
    "us_visa_raw_calls",
  ),
  // Temporary compatibility alias while legacy Agent Level readers are retired.
  usVisaRawAgentInteractions: dbTable(
    PMS_DB_NAME,
    "us_visa_raw_calls",
  ),
  usVisaRawAgentOccupancy: dbTable(
    PMS_DB_NAME,
    "us_visa_raw_agent_occupancy",
  ),
  usVisaRawEmailCases: dbTable(
    PMS_DB_NAME,
    "us_visa_raw_email_cases",
  ),
  usVisaRawChats: dbTable(
    PMS_DB_NAME,
    "us_visa_raw_chats",
  ),
  usVisaRawAgentLoginSessions: dbTable(PMS_DB_NAME, "us_visa_raw_agent_login_sessions"),
  usVisaRawAgentSystemAutoPauses: dbTable(PMS_DB_NAME, "us_visa_raw_agent_system_auto_pauses"),
  usVisaRawAgentActivity: dbTable(
    PMS_DB_NAME,
    "us_visa_raw_agent_activity",
  ),
  usVisaRawAgentPerformanceBySkill: dbTable(
    PMS_DB_NAME,
    "us_visa_raw_agent_performance_by_skill",
  ),
  usVisaCountryHolidays: dbTable(
    PMS_DB_NAME,
    "us_visa_country_holidays",
  ),
  usVisaEmployeeLedger: dbTable(
    PMS_DB_NAME, "us_visa_employee_ledger"
  ),
  usVisaKpiTargets: dbTable(PMS_DB_NAME, "us_visa_kpi_targets"),
  usVisaTaskOrderLedger: dbTable(
    PMS_DB_NAME, "us_visa_task_order_ledger"
  ),
  usVisaTaskOrderChangeHistory: dbTable(PMS_DB_NAME, "us_visa_task_order_change_history"),
  usVisaTaskOrderVersions: dbTable(PMS_DB_NAME, "us_visa_task_order_versions"),
  usVisaTaskOrderVersionProfiles: dbTable(PMS_DB_NAME, "us_visa_task_order_version_profiles"),
  usVisaTaskOrderVersionCountries: dbTable(PMS_DB_NAME, "us_visa_task_order_version_countries"),
  usVisaTaskOrderVersionHead: dbTable(PMS_DB_NAME, "us_visa_task_order_version_head"),
  usVisaStaffingRequirements: dbTable(PMS_DB_NAME, "us_visa_staffing_requirements"),
  usVisaStaffingRequirementHistory: dbTable(PMS_DB_NAME, "us_visa_staffing_requirement_history"),
  usVisaTaskOrderLedgerProfiles: dbTable(
    PMS_DB_NAME, "us_visa_task_order_ledger_profiles"
  ),
  usVisaQualityAudits: dbTable(
    PMS_DB_NAME, "us_visa_quality_audits"
  ),
  importHistoryLogs: dbTable(
    PMS_DB_NAME, "import_history_logs"
  ),
  frontstepsPoliciesRepository: dbTable(
    PMS_DB_NAME, "frontsteps_policies_repository"
  ),
  policyProcessingDocuments: dbTable(
    PMS_DB_NAME, "policy_processing_documents"
  ),
  policyExtractedPages: dbTable(
    PMS_DB_NAME, "policy_extracted_pages"
  ),
  policyExtractedSections: dbTable(
    PMS_DB_NAME, "policy_extracted_sections"
  ),
  policyProcessingJobs: dbTable(
    PMS_DB_NAME, "policy_processing_jobs"
  ),
  userAccessibleInterfaces: dbTable(
    PMS_DB_NAME, "frontsteps_admin_access"
  ),
  frontstepsAiPolicyVersions: dbTable(
    PMS_DB_NAME, "frontsteps_ai_policy_versions"
  ),
  frontstepsAiPolicySyncRuns: dbTable(
    PMS_DB_NAME, "frontsteps_ai_policy_sync_runs"
  ),
  frontstepsAiPolicyEvents: dbTable(
    PMS_DB_NAME, "frontsteps_ai_policy_events"
  ),
  frontstepsAiPolicyExtractionRuns: dbTable(
    PMS_DB_NAME, "frontsteps_ai_policy_extraction_runs"
  ),
  frontstepsAiPolicyPages: dbTable(
    PMS_DB_NAME, "frontsteps_ai_policy_pages"
  ),
  frontstepsAiPolicyChunks: dbTable(
    PMS_DB_NAME, "frontsteps_ai_policy_chunks"
  ),
  frontstepsAiPolicyInterpretationRuns: dbTable(
    PMS_DB_NAME, "frontsteps_ai_policy_interpretation_runs"
  ),
  frontstepsAiPolicyRuleCandidates: dbTable(
    PMS_DB_NAME, "frontsteps_ai_policy_rule_candidates"
  ),
  frontstepsAiPolicyInterpretationIssues: dbTable(
    PMS_DB_NAME, "frontsteps_ai_policy_interpretation_issues"
  ),
  frontstepsAiReportJobs: dbTable(
    PMS_DB_NAME, "frontsteps_ai_report_jobs"
  ),
  frontstepsAiReportSnapshots: dbTable(
    PMS_DB_NAME, "frontsteps_ai_report_snapshots"
  ),
  frontstepsAiReportSnapshotDependencies: dbTable(
    PMS_DB_NAME, "frontsteps_ai_report_snapshot_dependencies"
  ),
  frontstepsAiRuleValidations: dbTable(
    PMS_DB_NAME, "frontsteps_ai_rule_validations"
  ),
  frontstepsAiRuleValidationIssues: dbTable(
    PMS_DB_NAME, "frontsteps_ai_rule_validation_issues"
  ),
  frontstepsAiPolicyRuleSnapshots: dbTable(
    PMS_DB_NAME, "frontsteps_ai_policy_rule_snapshots"
  ),
  frontstepsAiPolicySnapshotRules: dbTable(
    PMS_DB_NAME, "frontsteps_ai_policy_snapshot_rules"
  ),
  frontstepsAiReportMetricResults: dbTable(
    PMS_DB_NAME, "frontsteps_ai_report_metric_results"
  ),
  frontstepsAiReportIntervals: dbTable(
    PMS_DB_NAME, "frontsteps_ai_report_intervals"
  ),
  frontstepsAiCalculationAudits: dbTable(
    PMS_DB_NAME, "frontsteps_ai_calculation_audits"
  ),
  frontstepsAiOperationalSettings: dbTable(
    PMS_DB_NAME, "frontsteps_ai_operational_settings"
  ),
  frontstepsAiOperationalSettingAudits: dbTable(
    PMS_DB_NAME, "frontsteps_ai_operational_setting_audits"
  ),
  frontstepsAiCaseClosureEvents: dbTable(
    PMS_DB_NAME, "frontsteps_ai_case_closure_events"
  ),
};

// ============================================================
// HRIS TABLES
// Authorization / admin access source
// ============================================================

export const hrisTables = {
  employeeProfile: dbTable(HRIS_DB_NAME, "employee_profile"),
  assignedAccounts: dbTable(HRIS_DB_NAME, "assigned_accounts"),
  sibsAccounts: dbTable(HRIS_DB_NAME, "sibs_accounts"),
  sibsDepartments: dbTable(HRIS_DB_NAME, "sibs_departments"),
};

// ============================================================
// DATABASE CONNECTION POOLS
// ============================================================

// DB1 - Kronos
export const kronosDb = createDbPool({
  host: process.env.DB1_HOST,
  port: process.env.DB1_PORT,
  user: process.env.DB1_USER,
  password: process.env.DB1_PASSWORD,
  database: process.env.DB1_NAME,
});

// DB2 - PMS
export const pmsDb = createDbPool({
  host: process.env.DB2_HOST,
  port: process.env.DB2_PORT,
  user: process.env.DB2_USER,
  password: process.env.DB2_PASSWORD,
  database: process.env.DB2_NAME,
});

// DB3 - HRIS
export const hrisDb = createDbPool({
  host: process.env.DB3_HOST,
  port: process.env.DB3_PORT,
  user: process.env.DB3_USER,
  password: process.env.DB3_PASSWORD,
  database: process.env.DB3_NAME,
});

// ============================================================
// CONNECTION TEST
// ============================================================

async function testSingleConnection(pool, label) {
  let connection;

  try {
    connection = await pool.getConnection();

    await connection.query("SET time_zone = ?", [DB_TIMEZONE]);

    const [[timezoneRow]] = await connection.query(`
      SELECT
        @@session.time_zone AS sessionTimeZone,
        NOW() AS currentTime
    `);

    console.log(`${label} connected successfully`);

    console.log(
      `${label} timezone: ${timezoneRow?.sessionTimeZone || DB_TIMEZONE}`,
    );

    console.log(
      `${label} current time: ${timezoneRow?.currentTime || "-"}`,
    );

    return true;
  } catch (error) {
    console.error(`${label} connection failed:`, {
      message: error.message,
      code: error.code,
      errno: error.errno,
      sqlState: error.sqlState,
    });

    return false;
  } finally {
    if (connection) {
      connection.release();
    }
  }
}

// ============================================================
// SET POOL TIMEZONE
// ============================================================

async function setPoolTimezone(pool, label) {
  let connection;

  try {
    connection = await pool.getConnection();

    await connection.query("SET time_zone = ?", [DB_TIMEZONE]);

    console.log(
      `${label} session timezone set to ${DB_TIMEZONE}`,
    );

    return true;
  } catch (error) {
    console.error(`Failed to set timezone for ${label}:`, {
      message: error.message,
      code: error.code,
    });

    return false;
  } finally {
    if (connection) {
      connection.release();
    }
  }
}

// ============================================================
// TEST ALL DATABASE CONNECTIONS
// ============================================================

export async function testDbConnections() {
  if (SKIP_DB_CHECK) {
    console.warn(
      "Skipping database connection checks because SKIP_DB_CHECK=true",
    );

    return true;
  }

  const connectionResults = await Promise.all([
    testSingleConnection(kronosDb, "Kronos DB"),
    testSingleConnection(pmsDb, "PMS DB"),
    testSingleConnection(hrisDb, "HRIS DB"),
  ]);

  await Promise.all([
    setPoolTimezone(kronosDb, "Kronos DB"),
    setPoolTimezone(pmsDb, "PMS DB"),
    setPoolTimezone(hrisDb, "HRIS DB"),
  ]);

  if (!connectionResults.every(Boolean)) {
    throw new Error(
      "One or more database connections failed.",
    );
  }

  // Ensure userAccessibleInterfaces table exists in PMS DB
  try {
    await pmsDb.execute(`
      CREATE TABLE IF NOT EXISTS ${pmsTables.userAccessibleInterfaces} (
        id INT NOT NULL AUTO_INCREMENT,
        employee_id VARCHAR(50) NOT NULL,
        employee_name VARCHAR(255) NOT NULL,
        department VARCHAR(255) DEFAULT '',
        interface_name VARCHAR(100) NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT NULL,
        created_by VARCHAR(255) DEFAULT NULL,
        updated_by VARCHAR(255) DEFAULT NULL,
        PRIMARY KEY (id),
        KEY idx_employee_id (employee_id),
        KEY idx_interface_name (interface_name)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
  } catch (tableError) {
    console.warn("Could not auto-ensure userAccessibleInterfaces table:", tableError.message);
  }

  return true;
}
