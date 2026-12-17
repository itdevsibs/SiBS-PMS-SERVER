import {resolveImportHistoryActor,buildImportHistoryEntry} from "../../repositories/shared/importHistoryRepository.js";
import { clearOccupancyCache } from "../../services/cache/occupancyCacheService.js";
import { clearUtilizationCache } from "../../services/cache/utilizationCacheService.js";
import { clearAbsenteeismCache } from "../../services/cache/absenteeismCacheService.js";
import { getDocumentedAhtReport } from "../../services/kpi/usVisa/calls/documentedAhtReportService.js";
import { invalidateWfmImportedKpiCache, readCachedWfmImportedKpi } from "../../services/cache/wfmImportedKpiCacheService.js";
import { getCountryOwnedReportScope } from "../../services/kpi/usVisa/calls/countryOwnedReportScope.js";
import { getSkillStatisticsTaskOrderCountryScope } from "../../services/kpi/usVisa/calls/skillStatisticsTaskOrderScope.js";
import { readVersionSnapshot, getPublishedVersion } from "../../services/taskOrderManagement/taskOrderVersionService.js";
import { buildTaskOrderFilterMetadata, validateTaskOrderReportScope } from "../../services/taskOrderManagement/taskOrderFilterResolver.js";
import { pmsDb, pmsTables } from "../../config/db.js";
import {
  listImportBatches,
  getBatchById,
  deleteBatchById,
} from "../../repositories/usVisa/imports/usVisaImportBatchRepository.js";
import { getWfmCallKpiDashboard } from "../../services/kpi/usVisa/calls/callKpiQueryService.js";
import { getUsVisaTaskOrderCountries } from "../../services/kpi/usVisa/calls/taskOrderFilter.js";
import { getActiveSkillStatisticsCountryScopes } from "../../services/kpi/usVisa/calls/skillStatisticsTaskOrderScope.js";
import { getSkillKpiDateBounds } from "../../repositories/usVisa/skillStatistics/usVisaSkillStatisticsKpiRepository.js";
import { getSkillStatisticsCallsReportData,
  getDistinctSkillStatisticsSkillsByCountry } from "../../repositories/usVisa/skillStatistics/usVisaSkillStatisticsCallsReportRepository.js";
import { getDistinctChatSkillsByCountry } from "../../repositories/usVisa/chats/usVisaChatKpiRepository.js";

const BAD_REQUEST_CODES = new Set([
  "INVALID_CUSTOM_DATE_RANGE",
  "INVALID_DATE_RANGE",
  "INVALID_REFERENCE_DATE",
  "INVALID_TASK_ORDER",
  "INVALID_VERSION",
  "VERSION_NOT_FOUND",
  "TASK_ORDER_SOURCE_MISMATCH", "COUNTRY_TASK_ORDER_MISMATCH", "INVALID_SOURCE_SYSTEM",
]);

export async function getDocumentedCallsAhtReport(req,res) {
  try {
    const result=await getDocumentedAhtReport(req.query);
    res.setHeader('Cache-Control','private, no-store');
    return res.json({success:true,...result});
  } catch(error) {
    const status=error.status || (BAD_REQUEST_CODES.has(error.code) ? 400 : 500);
    if (status>=500) console.error('GET /api/kpis/documented-calls-aht-report error:',error);
    return res.status(status).json({success:false,code:status<500 ? error.code : 'DOCUMENTED_AHT_REPORT_ERROR',
      message:status<500 ? error.message : 'Unable to fetch Documented Calls AHT report.'});
  }
}

export async function getCallsReport(req, res) {
  try {
    const {
      date,
      dateFrom,
      dateTo,
      country,
      sourceSystem,
      source,
      taskOrder,
      skill,
      taskOrderVersionId,
    } = req.managementEod?.reportQuery || req.query;
    const version = req.managementEod?.version || await getPublishedVersion(taskOrderVersionId || 'current');
    if (!req.managementEod && (taskOrder || country || (sourceSystem && sourceSystem !== 'US_VISA'))) {
      validateTaskOrderReportScope(await readVersionSnapshot(version.id),req.query);
    }
    const selectedSource = sourceSystem || source || "US_VISA";
    const selectedTaskOrders = taskOrder || null;
    const ledgerScope = req.managementEod ? {countries:[...new Set(req.managementEod.pairs.flatMap(p=>p.countries))]} : await getSkillStatisticsTaskOrderCountryScope(selectedTaskOrders,version.id);
    const isDirectTo = selectedTaskOrders && String(selectedTaskOrders).split(',').every(
      (part) => /(?:^|[^A-Z0-9])TO\s*\d+(?!\d)/i.test(part.trim()));
    const taskOrderCountries = isDirectTo || !selectedTaskOrders ? ledgerScope.countries
      : getUsVisaTaskOrderCountries(selectedSource, selectedTaskOrders);
    let effectiveDateFrom = dateFrom || date || undefined;
    let effectiveDateTo = dateTo || date || undefined;

    let result = await getSkillStatisticsCallsReportData({
      dateFrom: effectiveDateFrom,
      dateTo: effectiveDateTo,
      country: country || undefined,
      sourceSystem: selectedSource,
      taskOrder: taskOrder || undefined,
      taskOrderCountries,
      managementEodPairs: req.managementEod?.pairs,
      skill: skill || undefined,
    });

    // If no records found for the requested date, resolve to the latest date that
    // still satisfies the current report filters.
    let resolvedDate = date;
    if (!req.managementEod && result.rows.length === 0 && !dateFrom && !dateTo) {
      const dateRange = await getSkillKpiDateBounds({
        sourceSystem: selectedSource,
        taskOrder: taskOrder || undefined,
        taskOrderCountries,
        country: country || undefined,
        skill: skill || undefined,
      });
      if (dateRange?.maxDate) {
        effectiveDateFrom = dateRange.maxDate;
        effectiveDateTo = dateRange.maxDate;
        resolvedDate = dateRange.maxDate;
        result = await getSkillStatisticsCallsReportData({
          dateFrom: effectiveDateFrom,
          dateTo: effectiveDateTo,
          country: country || undefined,
          sourceSystem: selectedSource,
          taskOrder: taskOrder || undefined,
          taskOrderCountries,
          skill: skill || undefined,
        });
      }
    }

    return res.json({
      success: true,
      data: result.rows,
      coverage: result.coverage,
      metricSource: "SKILL_STATISTICS",
      taskOrderVersion: version,
      resolvedDate,
    });
  } catch (error) {
    console.error("GET /api/kpis/calls-report error:", error);
    return res.status(error.status||500).json({
      success: false,
      code: error.code || "CALLS_REPORT_ERROR",
      message: error.code ? error.message : "Unable to fetch Calls Report data.",
    });
  }
}


export async function getCallsReportSkillOptions(req, res) {
  try {
    return res.json({success: true, data: await getDistinctSkillStatisticsSkillsByCountry()});
  } catch (error) {
    console.error("GET /api/kpis/calls-report/skills error:", error);
    return res.status(500).json({success: false, code: "CALLS_REPORT_SKILLS_ERROR",
      message: "Unable to fetch Skill Statistics skills."});
  }
}

export async function getWfmCallsKpi(req, res) {
  try {
    if (req.query.taskOrder || req.query.country || req.query.sourceSystem) {
      validateTaskOrderReportScope(await readVersionSnapshot(req.query.taskOrderVersionId || 'current'),req.query);
    }
    const { data: dashboard, status: cacheStatus } = await readCachedWfmImportedKpi(
      "calls", req.query, () => getWfmCallKpiDashboard(req.query),
    );
    res.setHeader("X-PMS-KPI-Cache", cacheStatus);
    res.setHeader("Cache-Control", "private, no-store");

    return res.json({
      success: true,
      data: dashboard,
    });
  } catch (error) {
    if (BAD_REQUEST_CODES.has(error?.code)) {
      return res.status(400).json({
        success: false,
        code: error.code,
        message: error.message,
      });
    }

    console.error("GET /api/kpis/calls error:", {
      message: error.message,
      code: error.code,
    });

    return res.status(500).json({
      success: false,
      code: "WFM_CALL_KPI_ERROR",
      message: "Unable to fetch WFM Calls KPI data.",
    });
  }
}

export async function getWfmSkills(req, res) {
  try {
    const snapshot = await readVersionSnapshot(req.query.taskOrderVersionId || 'current');
    if (req.query.reportType === 'PROFILE_ONLY') {
      const metadata = buildTaskOrderFilterMetadata(snapshot);
      return res.json({success:true,...metadata});
    }
    const [callSkills, chatSkills] = await Promise.all([
      getDistinctSkillStatisticsSkillsByCountry(), getDistinctChatSkillsByCountry(),
    ]);
    const {taskOrders, countryScopes} = buildTaskOrderFilterMetadata(snapshot, callSkills);
    if (String(req.query?.reportType || '').toUpperCase() === 'SKILL_STATISTICS') {
      return res.json({success:true,data:callSkills,countryScopes,taskOrders,taskOrderVersion:snapshot.version});
    }
    const skillsByCountry = {...callSkills};
    for (const [country, skills] of Object.entries(chatSkills || {})) {
      skillsByCountry[country] = [...new Set([...(skillsByCountry[country]||[]),...skills])];
    }
    return res.json({success:true,data:skillsByCountry,chatSkillsByCountry:chatSkills,
      chatCountryScopes:countryScopes,taskOrders,taskOrderVersion:snapshot.version});
  } catch (error) {
    console.error('GET /api/kpis/skills error:',error);
    return res.status(error.status||500).json({success:false,code:error.code||'WFM_SKILLS_ERROR',
      message:error.code?error.message:'Unable to fetch WFM skills.'});
  }
}

function pickBatchResponse(batch = {}) {
  return {
    id: batch.id,
    batchCode: batch.batchCode,
    sourceFilename: batch.sourceFilename,
    sourceSystem: batch.sourceSystem,
    status: batch.status,
    totalRows: batch.totalRows,
    validRows: batch.validRows,
    invalidRows: batch.invalidRows,
    duplicateRows: batch.duplicateRows,
    warningRows: batch.warningRows,
    infoRows: batch.infoRows ?? 0,
    reportDateFrom: batch.reportDateFrom,
    reportDateTo: batch.reportDateTo,
    createdAt: batch.createdAt,
    completedAt: batch.completedAt,
  };
}

export async function getWfmImportedFiles(req, res) {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const offset = Math.max(Number(req.query.offset) || 0, 0);

    const batches = await listImportBatches({ limit, offset });

    return res.json({
      success: true,
      data: batches.map(pickBatchResponse),
      pagination: {
        limit,
        offset,
      },
    });
  } catch (error) {
    console.error("getWfmImportedFiles error:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to retrieve WFM imported files.",
    });
  }
}

export async function deleteWfmImportedFile(req, res) {
  try {
    const { uploadId } = req.params;
    const batch = await getBatchById(uploadId);

    if (!batch) {
      return res.status(404).json({
        success: false,
        message: "Import batch not found.",
      });
    }

    if (["UPLOADED","VALIDATING","IMPORTING"].includes(String(batch.status || "").toUpperCase())) return res.status(409).json({success:false,message:"An import that is still processing cannot be deleted."});
    const deleted = await deleteBatchById(batch.id, {
      isEmail: /EMAIL_RAW_DATA/i.test(String(batch.importProfileCode || "")),
      historyEntry: buildImportHistoryEntry("removed",batch,await resolveImportHistoryActor(req)),
    });
    if (!deleted) return res.status(404).json({success:false,message:"Import batch was already removed."});
    invalidateWfmImportedKpiCache();
    if (/AGENT_OCCUPANCY/i.test(String(batch.importProfileCode || ""))) {
      clearOccupancyCache();
      clearUtilizationCache();
      clearAbsenteeismCache();
    }

    return res.json({
      success: true,
      message: `Batch ${batch.batchCode} and all its imported rows were deleted successfully.`,
    });
  } catch (error) {
    console.error("deleteWfmImportedFile error:", error);
    if (error.code === "IMPORT_HISTORY_IDENTITY_UNVERIFIED" || error.code === "IMPORT_HISTORY_IDENTITY_UNAVAILABLE") {
      return res.status(error.status).json({success: false, code: error.code, message: error.message});
    }
    return res.status(500).json({
      success: false,
      message: "Unable to delete WFM imported file.",
    });
  }
}
