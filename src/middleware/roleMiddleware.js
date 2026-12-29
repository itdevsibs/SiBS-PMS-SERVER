import { bodReportRouteAllowed, isBodAuthorization } from "../services/auth/bodReportAccess.js";
import { pmsDb, pmsTables } from "../config/db.js";

// Maps role names to access values and checks route permissions.
const ROLE_ACCESS_VALUES = {
  admin: 7,
  bod: 6,
  om: 5,
  tl: 8,
  wfm: 9,
  som: 10,
  masterdata: 11,
  frontsteps: 11,
};

function getUserAccessValue(req) {
  const payloadValue = Number(
    req.user?.adminAccess ??
      req.user?.admin_access ??
      0
  );

  if (
    Number.isFinite(payloadValue) &&
    payloadValue > 0
  ) {
    return payloadValue;
  }

  const role = String(
    req.user?.role || ""
  )
    .toLowerCase()
    .trim();

  return ROLE_ACCESS_VALUES[role] || 0;
}

function hasAccess(
  req,
  allowedAccessValues = []
) {
  const accessValue =
    getUserAccessValue(req);

  return allowedAccessValues.includes(
    accessValue
  );
}

export function requireRole(
  allowedAccessValues = []
) {
  return (req, res, next) => {
    if (
      hasAccess(
        req,
        allowedAccessValues
      )
    ) {
      return next();
    }

    return res.status(403).json({
      success: false,
      error: "Access denied",
    });
  };
}

// FrontSteps can be assigned as an interface independently of HRIS admin_access.
// Login tokens carry the server-issued interface list so this remains enforced
// by the API rather than trusting the client-selected dashboard role.
export async function requireFrontStepsAccess(req, res, next) {
  if(isBodAuthorization(req.pmsAuthorization)) {
    if(bodReportRouteAllowed(req.method,req.originalUrl)) return next();
    return res.status(403).json({success:false,code:"BOD_REPORT_ONLY",message:"BOD access is limited to reporting."});
  }
  const roleAccess = getUserAccessValue(req);
  const hasFrontStepsRole = [7, 11].includes(roleAccess);
  const interfaces = Array.isArray(req.user?.accessibleInterfaces)
    ? req.user.accessibleInterfaces
    : [];
  const hasFrontStepsInterface = interfaces.some((value) => {
    const normalized = String(value || "").toLowerCase().replace(/[^a-z]/g, "");
    return normalized === "frontsteps" || normalized === "frontstepsaccount";
  });

  if (hasFrontStepsRole || hasFrontStepsInterface) {
    return next();
  }

  // Check the current server-side grant for sessions created before interface
  // claims were added, and apply access changes without waiting for token expiry.
  const employeeId = String(req.user?.username || "").trim();
  if (employeeId) {
    try {
      const [rows] = await pmsDb.execute(
        `SELECT 1 AS allowed
         FROM ${pmsTables.userAccessibleInterfaces}
         WHERE TRIM(employee_id) = TRIM(?)
           AND LOWER(REPLACE(interface_name, ' ', '')) IN ('frontsteps', 'frontstepsaccount')
         LIMIT 1`,
        [employeeId],
      );

      if (rows.length > 0) {
        return next();
      }
    } catch (error) {
      console.error("Unable to verify FrontSteps interface access:", error);
      return res.status(503).json({
        success: false,
        error: "Unable to verify FrontSteps access",
      });
    }
  }

  return res.status(403).json({
    success: false,
    error: "FrontSteps access required",
  });
}

const MEDRECORDS_ROLE_BY_PERMISSION = {
  imports: [7, 9, 11],
  batches: [7, 9, 11, 5, 6, 10],
  raw: [7, 9, 11],
  ledger: [7, 9, 11],
  reporting_read: [7, 9, 11, 5, 6, 10],
  config_read: [7, 9, 11, 5, 6, 10],
  config_draft: [7, 9, 11, 5],
  config_approve: [7, 6],
};

function hasMedRecordsInterfaceClaim(user) {
  const interfaces = Array.isArray(user?.accessibleInterfaces)
    ? user.accessibleInterfaces
    : [];
  return interfaces.some((value) => {
    const normalized = String(value || "").toLowerCase().replace(/[^a-z]/g, "");
    return normalized === "medrecords" || normalized === "medrecordsaccount";
  });
}

// Reuses PMS roleMiddleware + user_accessible_interfaces (frontsteps_admin_access)
// without automatically granting access to existing non-MedRecords users.
export function requireMedRecordsAccess(permission = "batches", options = {}) {
  const allowedRoles = MEDRECORDS_ROLE_BY_PERMISSION[permission] || [7, 9, 11];
  const db = options.db === undefined ? pmsDb : options.db;
  const table = options.table || pmsTables.userAccessibleInterfaces;

  return async (req, res, next) => {
    const roleAccess = getUserAccessValue(req);
    if (!allowedRoles.includes(roleAccess)) {
      return res.status(403).json({
        success: false,
        code: "ACCOUNT_ACCESS_DENIED",
        message: "MedRecords access denied.",
      });
    }

    const employeeId = String(req.user?.username || "").trim();
    if (!employeeId) {
      return res.status(403).json({
        success: false,
        code: "ACCOUNT_ACCESS_DENIED",
        message: "MedRecords access denied.",
      });
    }

    if (db) {
      try {
        const [rows] = await db.execute(
          `SELECT 1 AS allowed
           FROM ${table}
           WHERE TRIM(employee_id) = TRIM(?)
             AND LOWER(REPLACE(interface_name, ' ', '')) IN ('medrecords', 'medrecordsaccount')
           LIMIT 1`,
          [employeeId],
        );
        if (rows.length > 0) {
          return next();
        }
        return res.status(403).json({
          success: false,
          code: "ACCOUNT_ACCESS_DENIED",
          message: "MedRecords interface access required.",
        });
      } catch (error) {
        console.error("Unable to verify MedRecords interface access:", error);
        return res.status(503).json({
          success: false,
          code: "MEDRECORDS_UNAVAILABLE",
          message: "Unable to verify MedRecords access.",
        });
      }
    }

    if (hasMedRecordsInterfaceClaim(req.user)) {
      return next();
    }

    return res.status(403).json({
      success: false,
      code: "ACCOUNT_ACCESS_DENIED",
      message: "MedRecords interface access required.",
    });
  };
}

export function requireAdmin(
  req,
  res,
  next
) {
  return requireRole([
    7,
    6,
    5,
    8,
    9,
    10,
  ])(req, res, next);
}

/*
  Super Admin only
*/
export function requireSuperAdmin(
  req,
  res,
  next
) {
  return requireRole([7])(
    req,
    res,
    next
  );
}
