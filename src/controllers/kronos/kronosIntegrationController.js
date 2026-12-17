import {isManagementViewer} from '../../services/usVisa/usVisaManagementAuthorization.js';
import {assertManagedAttendanceAccount,assertManagedAttendanceEmployee} from '../../services/kronos/managementAttendanceScope.js';
import { enrichAttendanceSheetProfiles, verifyAttendanceProfileTicket, readAttendanceProfileImage } from "../../repositories/kronos/attendanceSheetProfileRepository.js";
import { getKronosTokenStatus } from "../../services/kronos/kronosTokenService.js";
import { getCallCenterOperationsAccountsWithMappings } from "../../services/kronos/kronosAccountScopeService.js";
import {
  getLiveAttendance,
  previewEmployeeAttendance,
  previewEmployeeTrackerHistory,
} from "../../services/kronos/kronosAttendanceService.js";

function sendControllerError(res, error, management = false) {
  const status = Number(error?.status) || 500;
  if(management && status>=500)return res.status(status).json({success:false,code:"SCOPED_ATTENDANCE_UNAVAILABLE",message:"Unable to verify the scoped attendance report. Retry later."});
  return res.status(status).json({
    success: false,
    code: error?.code || "KRONOS_INTEGRATION_ERROR",
    message: error?.message || "Kronos integration request failed.",
    ...(Array.isArray(error?.discoveredFields)
      ? { discoveredFields: error.discoveredFields }
      : {}),
  });
}

function safeMapping(mapping) {
  if (!mapping) return null;
  return {
    hrisAccountId: mapping.hrisAccountId,
    kronosAccountId: mapping.kronosAccountId,
    source: mapping.source || "LIVE_ACCOUNT_NAME",
    kronosAccountName: mapping.kronosAccountName || null,
  };
}

function safeScope(scope) {
  if (!scope) return null;
  return {
    accountId: scope.accountId,
    accountName: scope.accountName,
    departmentId: scope.departmentId,
    departmentName: scope.departmentName,
    kronosMapping: safeMapping(scope.kronosMapping),
  };
}

export async function getKronosIntegrationStatus(_req, res) {
  try {
    const status = await getKronosTokenStatus();
    return res.json({ success: true, data: status });
  } catch (error) {
    return sendControllerError(res, error);
  }
}

export async function getKronosCcoAccounts(req, res) {
  try {
    const accounts = await getCallCenterOperationsAccountsWithMappings();
    return res.json({
      success: true,
      data: (isManagementViewer(req.user)?accounts.filter(account=>{try{assertManagedAttendanceAccount(account);return true;}catch{return false;}}):accounts).map((account) => ({
        accountId: account.accountId,
        accountName: account.accountName,
        departmentId: account.departmentId,
        departmentName: account.departmentName,
        kronosMapping: safeMapping(account.kronosMapping),
        kronosResolution: account.kronosResolution || null,
      })),
    });
  } catch (error) {
    return sendControllerError(res, error, isManagementViewer(req.user));
  }
}

function buildQueryParams(req) {
  return {
    accountId: req.query.accountId,
    gyEmpCode: req.query.gyEmpCode || req.query.gy_emp_code || null,
    search: req.query.search || req.query.employee || req.query.query || null,
    dateFrom: req.query.dateFrom || req.query.date_from || null,
    dateTo: req.query.dateTo || req.query.date_to || null,
    page: req.query.page,
    limit: req.query.limit,
    forceRefresh: req.query.forceRefresh === "true" || req.query.forceRefresh === "1",
  };
}

export async function getKronosAttendanceSheet(req, res) {
  try {
    if(isManagementViewer(req.user)&&!req.usVisaManagementScope)return res.status(403).json({success:false,code:"US_VISA_SCOPE_DENIED"});
    const attendance = await getLiveAttendance({ ...buildQueryParams(req), sheetOnly: true, attendanceStatus: req.query.attendanceStatus ?? "all", role: req.query.role ?? "all", progressive: req.query.progressive === "true", prefetch: req.query.prefetch === "true", sessionId: req.query.sessionId, managementScope: req.usVisaManagementScope });
    const result = await enrichAttendanceSheetProfiles(attendance, req.user, { prefetch: req.query.prefetch === "true" });
    res.set("Cache-Control", "private, no-store");
    return res.json({
      success: true,
      data: {
        ...result,
        scope: safeScope(result.scope),
      },
    });
  } catch (error) {
    return sendControllerError(res, error, isManagementViewer(req.user));
  }
}

export async function getKronosTrackerHistoryPreview(req, res) {
  try {
    const result = await previewEmployeeTrackerHistory(buildQueryParams(req));
    return res.json({
      success: true,
      data: {
        ...result,
        scope: safeScope(result.scope),
      },
    });
  } catch (error) {
    return sendControllerError(res, error);
  }
}

export async function getKronosLiveAttendance(req, res) {
  try {
    const result = await getLiveAttendance(buildQueryParams(req));
    return res.json({
      success: true,
      data: {
        ...result,
        scope: safeScope(result.scope),
      },
    });
  } catch (error) {
    return sendControllerError(res, error);
  }
}

// Router authentication and role checks apply before ticket validation.
export async function getKronosAttendanceProfilePicture(req, res) {
  res.set("Cache-Control", "private, no-store");
  res.set("X-Content-Type-Options", "nosniff");
  if(isManagementViewer(req.user)){try{assertManagedAttendanceEmployee(req.usVisaManagementScope,req.params.sibsId);}catch{return res.status(403).end();}}
  const ticket = verifyAttendanceProfileTicket(req.params.sibsId, req.query.ticket, req.user);
  if (!ticket) return res.status(403).end();
  const image = await readAttendanceProfileImage(ticket.filename);
  if (!image) return res.status(404).end();
  return res.type(image.mime).send(image.bytes);
}
