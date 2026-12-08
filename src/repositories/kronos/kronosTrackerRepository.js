import { captureKpiDurationEvidence, trackerDurationCandidatePaths } from "../../services/kronos/kronosEmployeeKpiDurationEvidence.js";
import { getKronosApiResponse } from "../../services/kronos/kronosApiClient.js";

const OPTIMIZED_ATTENDANCE_ENDPOINT = "/api/v1/employee-attendance";
const OPTIMIZED_ATTENDANCE_LIMIT = 100;
const OPTIMIZED_ATTENDANCE_MAX_PAGES = 1000;
const OPTIMIZED_ATTENDANCE_CONCURRENCY = 3;
const ATTENDANCE_CACHE_MS = 30 * 60 * 1000;
const ATTENDANCE_CACHE_MAX_ENTRIES = 30;
const attendanceCache = new Map();
const attendanceInFlight = new Map();

// Utilization-only tracker relationship path retained because it is faster for
// the smaller set of occupancy-targeted employees. Headcount and Absenteeism
// continue using the bulk/date-filtered /employee-attendance optimized view.
const EMPLOYEE_RESOURCE_PREFIX = "/api/v1/employees";
const UTILIZATION_TRACKER_CONCURRENCY = 6;
const UTILIZATION_TRACKER_PAGE_LIMIT = 100;
const UTILIZATION_TRACKER_MAX_PAGES = 1000;
const UTILIZATION_TRACKER_CACHE_MS = 30 * 60 * 1000;
const UTILIZATION_TRACKER_CACHE_MAX_ENTRIES = 2500;
const UTILIZATION_TRACKER_REFRESH_OVERLAP_ROWS = 100;
const utilizationTrackerCache = new Map();
const utilizationTrackerInFlight = new Map();
const UTILIZATION_TRACKER_SOURCE_ENDPOINT = `${EMPLOYEE_RESOURCE_PREFIX}/{gy_emp_code}/trackers`;

function cleanText(value) {
  return String(value ?? "").trim();
}

export function normalizeTrackerEmployeeUid(value) {
  return cleanText(value)
    .replace(/^SIB-\s*/i, "")
    .trim()
    .toUpperCase();
}

function normalizeDate(value) {
  const text = cleanText(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const match = text.match(/^(\d{4}-\d{2}-\d{2})[T\s]/);
  return match ? match[1] : null;
}

function getValueByPath(source, path) {
  if (!source || !path) return undefined;
  return String(path)
    .split(".")
    .reduce((value, key) => (value == null ? undefined : value[key]), source);
}

function firstDefinedValue(source, candidates = []) {
  for (const candidate of candidates) {
    const value = getValueByPath(source, candidate);
    if (value !== undefined && value !== null && cleanText(value) !== "") {
      return value;
    }
  }
  return undefined;
}

function normalizeBoolean(value) {
  if (value === true || value === false) return value;
  if (value === 1 || value === "1" || String(value).toLowerCase() === "true") return true;
  if (value === 0 || value === "0" || String(value).toLowerCase() === "false") return false;
  return null;
}

function extractPagination(payload, requestedPage = 1, requestedLimit = OPTIMIZED_ATTENDANCE_LIMIT) {
  const pagination = payload?.pagination || payload?.data?.pagination || {};
  return {
    currentPage:
      Number(pagination.currentPage ?? pagination.current_page ?? requestedPage) || requestedPage,
    totalPages: Number(pagination.totalPages ?? pagination.total_pages ?? 0) || 0,
    totalRecords: Number(pagination.totalRecords ?? pagination.total ?? NaN),
    limit: Number(pagination.limit ?? requestedLimit) || requestedLimit,
    hasNextPage: normalizeBoolean(
      pagination.hasNextPage ?? pagination.has_next_page ?? null,
    ),
  };
}

function timestampToEpochMs(value) {
  if (value == null || value === "") return null;
  const raw = cleanText(value);
  if (!raw || raw === "0000-00-00 00:00:00") return null;

  const sqlMatch = raw.match(
    /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/,
  );
  if (sqlMatch && !/[zZ]|[+-]\d{2}:?\d{2}$/.test(raw)) {
    const [, year, month, day, hour, minute, second = "00"] = sqlMatch;
    return Date.UTC(
      Number(year), Number(month) - 1, Number(day),
      Number(hour), Number(minute), Number(second),
    );
  }

  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed.getTime();
}

function normalizeSqlDateTime(value) {
  const raw = cleanText(value);
  if (!raw || raw === "0000-00-00 00:00:00") return null;
  const match = raw.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?/);
  if (match) return `${match[1]} ${match[2]}:${match[3] || "00"}`;
  return raw;
}

function positiveRecordedWorkHours(value) {
  if (value == null || String(value).trim() === "") return false;
  const raw = String(value).trim();
  const numeric = Number(raw);
  if (Number.isFinite(numeric)) return numeric > 0;
  const clock = raw.match(/^(\d{1,3}):(\d{2})(?::(\d{2}))?$/);
  return Boolean(clock && Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3] || 0) > 0);
}

function normalizeTrackerRow(row = {}) {
  const employeeUid = normalizeTrackerEmployeeUid(
    firstDefinedValue(row, [
      "gy_emp_code", "employee.gy_emp_code", "employee_code", "sibs_id",
    ]),
  );
  const trackerDateValue = firstDefinedValue(row, [
    "gy_tracker_date", "tracker.gy_tracker_date", "tracker_date", "work_date",
  ]);
  const loginValue = firstDefinedValue(row, [
    "gy_tracker_login", "tracker.gy_tracker_login", "tracker_login", "login",
  ]);
  const logoutValue = firstDefinedValue(row, [
    "gy_tracker_logout", "tracker.gy_tracker_logout", "tracker_logout", "logout",
  ]);

  const workDate = normalizeDate(trackerDateValue) || normalizeDate(loginValue);
  const loginEpochMs = timestampToEpochMs(loginValue);
  const logoutEpochMs = timestampToEpochMs(logoutValue);

  return {
    employeeUid,
    gyEmpId: Number(
      firstDefinedValue(row, ["gy_emp_id", "employee.gy_emp_id", "employee_id"]) || 0,
    ) || null,
    trackerId: Number(
      firstDefinedValue(row, ["gy_tracker_id", "tracker.gy_tracker_id", "tracker_id"]) || 0,
    ) || null,
    workDate,
    loginAt: normalizeSqlDateTime(loginValue),
    logoutAt: normalizeSqlDateTime(logoutValue),
    loginEpochMs,
    logoutEpochMs,
    hasRecordedWorkingHours: positiveRecordedWorkHours(firstDefinedValue(row, [
      "gy_tracker_wh", "tracker.gy_tracker_wh", "gy_tracker_ath",
      "tracker.gy_tracker_ath", "worked_hours", "total_hours", "work_hours",
    ])),
    evidenceWorkHours: firstDefinedValue(row, ["evidence_work_hours", "gy_tracker_wh", "tracker.gy_tracker_wh", "gy_tracker_ath", "tracker.gy_tracker_ath", "worked_hours", "total_hours", "work_hours"]),
    trackerStatus: firstDefinedValue(row, [
      "gy_tracker_status", "tracker.gy_tracker_status", "tracker_status",
    ]),
    reasonStatus: firstDefinedValue(row, [
      "gy_tracker_reason_status", "tracker.gy_tracker_reason_status", "reason_status",
    ]),
    reason: firstDefinedValue(row, [
      "gy_tracker_reason", "tracker.gy_tracker_reason", "reason",
    ]),
    raw: row,
  };
}

export function aggregateTrackerEmployeeDays(rows = [], allowedEmployeeUids = null) {
  const allowedSet = allowedEmployeeUids?.length
    ? new Set(allowedEmployeeUids.map(normalizeTrackerEmployeeUid).filter(Boolean))
    : null;
  const groups = new Map();

  for (const rawRow of rows) {
    const row = normalizeTrackerRow(rawRow);
    if (!row.employeeUid || !row.workDate) continue;
    if (allowedSet && !allowedSet.has(row.employeeUid)) continue;

    const key = `${row.employeeUid}|${row.workDate}`;
    const current = groups.get(key) || {
      employeeUid: row.employeeUid,
      gyEmpId: row.gyEmpId,
      workDate: row.workDate,
      firstLoginAt: null,
      firstLoginEpochMs: null,
      lastLogoutAt: null,
      lastLogoutEpochMs: null,
      trackerRowCount: 0,
      trackerIds: [],
      trackerStatuses: [],
      trackerReasons: [],
      trackerIntervals: [],
      hasVerifiedWorkingHours: false,
      recordedWorkHoursEvidence: [],
    };

    current.trackerRowCount += 1;
    if (row.evidenceWorkHours != null && ["number", "string"].includes(typeof row.evidenceWorkHours)) current.recordedWorkHoursEvidence.push({trackerId: row.trackerId, value: row.evidenceWorkHours});
    if (row.hasRecordedWorkingHours) current.hasVerifiedWorkingHours = true;
    if (row.loginEpochMs !== null) {
      current.trackerIntervals.push({
        loginEpochMs: row.loginEpochMs,
        logoutEpochMs: row.logoutEpochMs,
      });
    }
    if (row.trackerId) current.trackerIds.push(row.trackerId);
    if (row.trackerStatus !== undefined) current.trackerStatuses.push(row.trackerStatus);
    if (row.reason) current.trackerReasons.push(row.reason);
    if (!current.gyEmpId && row.gyEmpId) current.gyEmpId = row.gyEmpId;

    if (
      row.loginEpochMs !== null &&
      (current.firstLoginEpochMs === null || row.loginEpochMs < current.firstLoginEpochMs)
    ) {
      current.firstLoginEpochMs = row.loginEpochMs;
      current.firstLoginAt = row.loginAt;
    }
    if (
      row.logoutEpochMs !== null &&
      (current.lastLogoutEpochMs === null || row.logoutEpochMs > current.lastLogoutEpochMs)
    ) {
      current.lastLogoutEpochMs = row.logoutEpochMs;
      current.lastLogoutAt = row.logoutAt;
    }
    groups.set(key, current);
  }

  return [...groups.values()]
    .map((row) => {
      const hasLogin = row.firstLoginEpochMs !== null;
      const hasLogout = row.lastLogoutEpochMs !== null;
      const shiftSeconds =
        hasLogin && hasLogout && row.lastLogoutEpochMs > row.firstLoginEpochMs
          ? Math.round((row.lastLogoutEpochMs - row.firstLoginEpochMs) / 1000)
          : null;
      return {
        ...row,
        hasLogin,
        hasLogout,
        isPresent: hasLogin,
        shiftSeconds,
        shiftStatus: shiftSeconds && shiftSeconds > 0 ? "COMPLETE" : "INCOMPLETE",
      };
    })
    .sort((left, right) => {
      if (left.workDate !== right.workDate) {
        return String(left.workDate).localeCompare(String(right.workDate));
      }
      return String(left.employeeUid).localeCompare(String(right.employeeUid));
    });
}

async function requestKronosEndpoint(endpoint, options = {}) {
  try {
    return await getKronosApiResponse(endpoint, options);
  } catch (error) {
    const params = options?.params || null;
    const wrapped = new Error(
      `Kronos API request failed for ${endpoint}${params ? ` with params ${JSON.stringify(params)}` : ""}: ${error?.message || "Server error."}`,
    );
    wrapped.code = error?.code || "KRONOS_REQUEST_FAILED";
    wrapped.status = Number(error?.status || 0) || 500;
    wrapped.endpoint = endpoint;
    wrapped.params = params;
    wrapped.attempts = error?.attempts || 1;
    wrapped.elapsedMs = error?.elapsedMs ?? null;
    wrapped.cause = error;
    throw wrapped;
  }
}

async function mapWithConcurrency(items, concurrency, worker) {
  if (!items.length) return [];
  const safeConcurrency = Math.max(1, Math.min(Number(concurrency) || 1, 12));
  const results = new Array(items.length);
  let nextIndex = 0;
  async function runWorker() {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(safeConcurrency, items.length) }, () => runWorker()),
  );
  return results;
}

function failIncompleteAttendance(message, code = "KRONOS_ATTENDANCE_INCOMPLETE") {
  const error = new Error(message);
  error.code = code;
  error.status = 502;
  throw error;
}


function utilizationRelationshipPagination(payload = {}) {
  const pagination = payload?.pagination || {};
  return {
    hasMore: normalizeBoolean(
      pagination.has_more ?? pagination.hasMore ?? pagination.hasNextPage ?? pagination.has_next_page ?? null,
    ),
    nextCursor: Number(pagination.next_cursor ?? pagination.nextCursor ?? 0) || 0,
    currentCursor: Number(pagination.current_cursor ?? pagination.currentCursor ?? 0) || 0,
    currentPage: Number(pagination.currentPage ?? pagination.current_page ?? 0) || 0,
    totalPages: Number(pagination.totalPages ?? pagination.total_pages ?? 0) || 0,
    limit: Number(pagination.limit ?? UTILIZATION_TRACKER_PAGE_LIMIT) || UTILIZATION_TRACKER_PAGE_LIMIT,
  };
}

function utilizationTrackerRowId(row = {}) {
  const value = Number(firstDefinedValue(row, [
    "gy_tracker_id", "tracker.gy_tracker_id", "tracker_id", "id",
  ]));
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function dedupeUtilizationTrackerRows(rows = []) {
  const byKey = new Map();
  for (const row of rows) {
    const id = utilizationTrackerRowId(row);
    const key = id == null ? `json:${JSON.stringify(row)}` : `id:${id}`;
    byKey.set(key, row);
  }
  return [...byKey.values()];
}

function utilizationTrackerRefreshCursor(rows = []) {
  const ids = [...new Set(rows.map(utilizationTrackerRowId).filter(Boolean))].sort((a, b) => a - b);
  if (ids.length <= UTILIZATION_TRACKER_REFRESH_OVERLAP_ROWS) return 0;
  const cursorIndex = ids.length - UTILIZATION_TRACKER_REFRESH_OVERLAP_ROWS - 1;
  return ids[Math.max(0, cursorIndex)] || 0;
}

function rememberUtilizationTrackerCache(key, data) {
  utilizationTrackerCache.set(key, {
    data,
    expiresAt: Date.now() + UTILIZATION_TRACKER_CACHE_MS,
  });
  while (utilizationTrackerCache.size > UTILIZATION_TRACKER_CACHE_MAX_ENTRIES) {
    utilizationTrackerCache.delete(utilizationTrackerCache.keys().next().value);
  }
}

async function fetchUtilizationTrackerHistoryUncached(employeeUid, { afterId = 0 } = {}) {
  const endpoint = `${EMPLOYEE_RESOURCE_PREFIX}/${encodeURIComponent(employeeUid)}/trackers`;
  const allRows = [];
  let requestCount = 0;
  let mode = afterId > 0 ? "CURSOR" : null;
  let nextCursor = Number(afterId) || 0;
  let page = 1;

  for (let attempt = 0; attempt < UTILIZATION_TRACKER_MAX_PAGES; attempt += 1) {
    const params = { limit: UTILIZATION_TRACKER_PAGE_LIMIT };
    if (mode === "CURSOR") params.after_id = nextCursor;
    if (mode === "PAGE") params.page = page;

    const payload = await requestKronosEndpoint(endpoint, {
      params,
      retryTransient: true,
      kpiShared: true,
    });
    requestCount += 1;
    if (payload?.success === false || !Array.isArray(payload?.data)) {
      failIncompleteAttendance(
        `Kronos tracker relationship did not return a data array for ${employeeUid}.`,
        "KRONOS_TRACKER_RELATIONSHIP_INCOMPLETE",
      );
    }

    const batch = payload.data;
    allRows.push(...batch);
    const info = utilizationRelationshipPagination(payload);

    if (mode === null) {
      mode = info.currentCursor || info.nextCursor || payload?.pagination?.has_more !== undefined
        ? "CURSOR"
        : info.totalPages > 0
          ? "PAGE"
          : "SINGLE";
    }

    if (mode === "CURSOR") {
      if (info.hasMore === false || batch.length === 0) {
        return {
          rows: dedupeUtilizationTrackerRows(allRows),
          requestCount,
          paginationMode: "CURSOR",
        };
      }
      if (!Number.isSafeInteger(info.nextCursor) || info.nextCursor <= nextCursor) {
        failIncompleteAttendance(
          `Kronos tracker cursor did not advance for employee ${employeeUid}.`,
          "KRONOS_TRACKER_RELATIONSHIP_CURSOR_INVALID",
        );
      }
      nextCursor = info.nextCursor;
      continue;
    }

    if (mode === "PAGE") {
      const currentPage = info.currentPage || page;
      if (currentPage !== page || !Number.isSafeInteger(info.totalPages) || info.totalPages < 1) {
        failIncompleteAttendance(
          `Kronos tracker relationship pagination is invalid for ${employeeUid}.`,
          "KRONOS_TRACKER_RELATIONSHIP_PAGINATION_INVALID",
        );
      }
      if (page >= info.totalPages || batch.length === 0) {
        return {
          rows: dedupeUtilizationTrackerRows(allRows),
          requestCount,
          paginationMode: "PAGE",
        };
      }
      page += 1;
      continue;
    }

    return {
      rows: dedupeUtilizationTrackerRows(allRows),
      requestCount,
      paginationMode: "SINGLE",
    };
  }

  failIncompleteAttendance(
    `Kronos tracker relationship exceeded ${UTILIZATION_TRACKER_MAX_PAGES} pages for ${employeeUid}.`,
    "KRONOS_TRACKER_RELATIONSHIP_PAGE_LIMIT_EXCEEDED",
  );
}

function mergeUtilizationTrackerHistory(cachedData, refreshedData) {
  return {
    rows: dedupeUtilizationTrackerRows([
      ...(cachedData?.rows || []),
      ...(refreshedData?.rows || []),
    ]),
    paginationMode: refreshedData?.paginationMode || cachedData?.paginationMode || "CURSOR",
  };
}

async function refreshUtilizationTrackerHistory(uid, cachedData = null) {
  if (cachedData?.paginationMode === "CURSOR") {
    const afterId = utilizationTrackerRefreshCursor(cachedData.rows);
    const refreshed = await fetchUtilizationTrackerHistoryUncached(uid, { afterId });
    return {
      ...mergeUtilizationTrackerHistory(cachedData, refreshed),
      requestCount: refreshed.requestCount,
    };
  }
  return fetchUtilizationTrackerHistoryUncached(uid);
}

async function fetchUtilizationTrackerHistory(employeeUid) {
  const uid = normalizeTrackerEmployeeUid(employeeUid);
  if (!uid) {
    failIncompleteAttendance(
      "A valid employee code is required for tracker relationship fetch.",
      "KRONOS_TRACKER_EMPLOYEE_CODE_INVALID",
    );
  }

  const cached = utilizationTrackerCache.get(uid);
  if (cached && cached.expiresAt > Date.now()) {
    return { rows: cached.data.rows, requestCount: 0 };
  }

  let pending = utilizationTrackerInFlight.get(uid);
  let sharedPending = true;
  if (!pending) {
    sharedPending = false;
    pending = refreshUtilizationTrackerHistory(uid, cached?.data || null)
      .then((data) => {
        rememberUtilizationTrackerCache(uid, data);
        return data;
      });
    utilizationTrackerInFlight.set(uid, pending);
    pending.finally(() => utilizationTrackerInFlight.delete(uid)).catch(() => {});
  }

  const data = await pending;
  return { rows: data.rows, requestCount: sharedPending ? 0 : data.requestCount };
}

async function fetchUtilizationTrackersByEmployees(employeeUids = []) {
  const normalized = [
    ...new Set(employeeUids.map(normalizeTrackerEmployeeUid).filter(Boolean)),
  ];
  const results = await mapWithConcurrency(
    normalized,
    UTILIZATION_TRACKER_CONCURRENCY,
    async (employeeUid) => fetchUtilizationTrackerHistory(employeeUid),
  );
  return {
    rows: results.flatMap((result) => result.rows),
    requestCount: results.reduce((sum, result) => sum + Number(result.requestCount || 0), 0),
  };
}

/**
 * Utilization-only tracker source. This intentionally preserves the previously
 * faster per-employee relationship/caching behavior while Headcount and
 * Absenteeism continue using the bulk/date-filtered attendance optimized view.
 */
export async function getKronosUtilizationTrackerEmployeeDayRows({
  kronosAccountId, employeeUids = [], dateFrom, dateTo, forceRefresh = false,
} = {}) {
  const accountId = Number(kronosAccountId);
  const from = normalizeDate(dateFrom);
  const to = normalizeDate(dateTo);
  const allowedUids = [...new Set(employeeUids.map(normalizeTrackerEmployeeUid).filter(Boolean))];

  if (!Number.isSafeInteger(accountId) || accountId <= 0 || !from || !to || from > to) {
    failIncompleteAttendance(
      "Valid Kronos account ID and date range are required.",
      "KRONOS_ATTENDANCE_FILTER_INVALID",
    );
  }
  if (!allowedUids.length) {
    return {
      rows: [],
      sourceRows: 0,
      requestCount: 0,
      accountMatchedRows: 0,
      sourceEndpoint: UTILIZATION_TRACKER_SOURCE_ENDPOINT,
      rawSourceEndpoint: null,
      fetchMode: "EMPLOYEE_TRACKER_RELATIONSHIP_LOCAL_DATE_FILTER",
    };
  }

  const dataset = await fetchUtilizationTrackersByEmployees(allowedUids);
  const employeeSet = new Set(allowedUids);
  const matching = dataset.rows.filter((row) => {
    const employeeUid = normalizeTrackerEmployeeUid(firstDefinedValue(row, [
      "gy_emp_code", "employee.gy_emp_code", "employee_code", "sibs_id",
    ]));
    const day = normalizeDate(firstDefinedValue(row, [
      "gy_tracker_date", "tracker.gy_tracker_date", "gy_tracker_login", "tracker.gy_tracker_login",
    ]));
    const rawAccountId = firstDefinedValue(row, [
      "gy_acc_id", "gy_account_id", "account_id", "account.gy_acc_id",
    ]);
    const rowAccountId = rawAccountId == null ? null : Number(rawAccountId);
    const accountMatches = !Number.isFinite(rowAccountId) || rowAccountId === accountId;
    return employeeSet.has(employeeUid) && accountMatches && day && day >= from && day <= to;
  });

  return {
    rows: aggregateTrackerEmployeeDays(matching, allowedUids),
    sourceRows: matching.length,
    accountMatchedRows: matching.length,
    requestCount: dataset.requestCount,
    sourceEndpoint: UTILIZATION_TRACKER_SOURCE_ENDPOINT,
    rawSourceEndpoint: null,
    fetchMode: "EMPLOYEE_TRACKER_RELATIONSHIP_LOCAL_DATE_FILTER",
  };
}

function findCoveringAttendance(map, accountId, from, to, { cache = false, variant = "" } = {}) {
  const now = Date.now();
  let best = null;
  let shortest = Infinity;
  for (const [key, entry] of map) {
    const [id, start, end, keyVariant = ""] = key.split("|");
    if (keyVariant !== variant || Number(id) !== accountId || start > from || end < to) continue;
    if (cache && entry.expiresAt <= now) {
      map.delete(key);
      continue;
    }
    const width = Date.parse(end) - Date.parse(start);
    if (width < shortest) {
      best = entry;
      shortest = width;
    }
  }
  return best;
}

// After progressive weekly loads, reconstruct a full-range raw attendance
// collection from verified cached weekly partitions. This avoids a second
// 42-day Kronos fetch solely to calculate the canonical six-week summary.
export function findPartitionedAttendanceCache(accountId, from, to, cacheEntries = attendanceCache, variant = "", employeeKpiEvidence = false) {
  const now = Date.now();
  const entries = [];
  for (const [key, entry] of cacheEntries) {
    if (entry.expiresAt <= now) { cacheEntries.delete(key); continue; }
    const [id, start, end, keyVariant = ""] = key.split("|");
    if (keyVariant !== variant || Number(id) !== accountId || start > to || end < from) continue;
    entries.push({ start, end, data: entry.data });
  }
  let cursor = from;
  const parts = [];
  while (cursor <= to) {
    const selected = entries
      .filter((entry) => entry.start <= cursor && entry.end >= cursor)
      .sort((left, right) => right.end.localeCompare(left.end))[0];
    if (!selected) return null; // Never return an incomplete KPI window.
    parts.push({ ...selected, from: cursor });
    cursor = new Date(Date.parse(`${selected.end}T00:00:00Z`) + 86400000)
      .toISOString().slice(0, 10);
  }
  const rows = parts.flatMap(({ data, from: lower, end }) =>
    data.rows.filter((row) => {
      const day = normalizeDate(firstDefinedValue(row, [
        "gy_tracker_date", "tracker.gy_tracker_date", "gy_tracker_login",
        ...(employeeKpiEvidence ? ["kpiWorkDate","kpiLoginAt"] : []),
      ]));
      return employeeKpiEvidence&&!day || Boolean(day && day >= lower && day <= end && day <= to);
    }));
  return { rows, sourceRows: rows.length, requestCount: 0, kpiPaginationVerified:parts.every(p=>p.data.kpiPaginationVerified===true) };
}

function rememberAttendanceCache(key, data) {
  attendanceCache.set(key, { data, expiresAt: Date.now() + ATTENDANCE_CACHE_MS });
  while (attendanceCache.size > ATTENDANCE_CACHE_MAX_ENTRIES) {
    attendanceCache.delete(attendanceCache.keys().next().value);
  }
}

/**
 * Shared KPI tracker source for Utilization, Headcount and Absenteeism.
 * Kronos performs the account/date filtering once through the optimized
 * /employee-attendance view. PMS then narrows those rows to the ledger/TO
 * employee codes without issuing N per-employee tracker-history requests.
 */
async function getKronosAttendancePartition({
  kronosAccountId, employeeUids = [], dateFrom, dateTo, forceRefresh = false,
  employeeKpiEvidence = false, evidencePaths = [], employeeIdentityIds = {},
} = {}) {
  const accountId = Number(kronosAccountId);
  const from = normalizeDate(dateFrom);
  const to = normalizeDate(dateTo);
  const allowedUids = [...new Set(employeeUids.map(normalizeTrackerEmployeeUid).filter(Boolean))];

  if (!Number.isSafeInteger(accountId) || accountId <= 0 || !from || !to || from > to) {
    failIncompleteAttendance(
      "Valid Kronos account ID and date range are required.",
      "KRONOS_ATTENDANCE_FILTER_INVALID",
    );
  }
  if (!allowedUids.length) {
    return {
      rows: [], sourceRows: 0, requestCount: 0, accountMatchedRows: 0,
      sourceEndpoint: OPTIMIZED_ATTENDANCE_ENDPOINT,
      rawSourceEndpoint: null,
      fetchMode: "OPTIMIZED_DATE_FILTERED_ATTENDANCE",
    };
  }

  const startedAt = Date.now();
  const paths = employeeKpiEvidence ? [...new Set(evidencePaths)].sort() : [];
  if (paths.length > 5 || paths.some(p => typeof p !== "string" || !/^\w+(\.\w+){0,3}$/.test(p) || p.split(".").some(k=>["__proto__","constructor","prototype"].includes(k)))) throw Error("INVALID_EMPLOYEE_KPI_EVIDENCE_PATH");
  const variant = paths.length ? JSON.stringify(paths) : "";
  const key = `${accountId}|${from}|${to}${variant ? `|${variant}` : ""}`;
  const cached = forceRefresh ? null : findCoveringAttendance(attendanceCache, accountId, from, to, { cache: true, variant });
  let dataset = cached?.data || null;
  if (!dataset && !forceRefresh) {
    dataset = findPartitionedAttendanceCache(accountId, from, to, attendanceCache, variant, employeeKpiEvidence);
  }
  if(employeeKpiEvidence&&dataset?.kpiPaginationVerified!==true)dataset=null;
  const cacheStatus = dataset ? (cached ? "HIT" : "PARTITION_CACHE") : null;
  let sharedPending = false;
  let sharedWaitMs = 0;
  let queueWaitMs = 0;

  if (!dataset) {
    // Share only identical unfinished partitions. A covering request may be
    // much slower; completed covering datasets remain reusable.
    let pendingEntry = attendanceInFlight.get(key);
    let pending = pendingEntry?.promise || pendingEntry || null;
    if (pending && forceRefresh && employeeKpiEvidence && !pendingEntry?.forceRefresh) {
      // A manual recalculation must not simply reuse a pre-refresh request.
      // Wait for it to settle so an older completion cannot replace the new cache.
      try { await pending; } catch { /* retry the requested partition */ }
      return getKronosAttendancePartition({kronosAccountId,employeeUids,dateFrom,dateTo,forceRefresh,employeeKpiEvidence,evidencePaths,employeeIdentityIds});
    }
    if (pending) sharedPending = true;

    if (!pending) {
      pending = (async () => {
        const requestPage = async (page) => {
          const payload = await requestKronosEndpoint(OPTIMIZED_ATTENDANCE_ENDPOINT, {
            params: {
              account_id: accountId,
              date_from: from,
              date_to: to,
              page,
              limit: OPTIMIZED_ATTENDANCE_LIMIT,
            },
            retryTransient: true,
            kpiShared: true,
            onKpiQueueWait: ms => { queueWaitMs += ms; },
          });
          if (payload?.success === false || !Array.isArray(payload?.data)) {
            failIncompleteAttendance(`Kronos attendance page ${page} did not return a data array.`);
          }
          return payload;
        };

        const first = await requestPage(1);
        const firstInfo = extractPagination(first, 1, OPTIMIZED_ATTENDANCE_LIMIT);
        const totalPages = firstInfo.totalPages;
        const rawPagination=first?.pagination??first?.data?.pagination;
        if(totalPages===0 && Number(rawPagination?.totalPages??rawPagination?.total_pages)===0 && Number(rawPagination?.currentPage??rawPagination?.current_page)===1 && firstInfo.totalRecords===0 && !first.data.length){
          const result={sourceRows:0,rows:[],requestCount:1,kpiPaginationVerified:true};rememberAttendanceCache(key,result);return result;
        }
        if (
          !Number.isSafeInteger(totalPages) || totalPages < 1 ||
          totalPages > OPTIMIZED_ATTENDANCE_MAX_PAGES
        ) {
          failIncompleteAttendance(
            "Kronos attendance did not provide a valid totalPages value.",
            "KRONOS_ATTENDANCE_PAGINATION_INVALID",
          );
        }

        const strictPage = (payload, page) => {
          const m=payload?.pagination??payload?.data?.pagination;
          const current=Number(m?.currentPage??m?.current_page),pages=Number(m?.totalPages??m?.total_pages),total=Number(m?.totalRecords??m?.total);
          return current===page&&pages===totalPages&&Number.isSafeInteger(total)&&total>=0&&total===firstInfo.totalRecords;
        };
        let kpiPaginationVerified=strictPage(first,1);
        const resultPages = new Array(totalPages);
        resultPages[0] = first.data;
        const pageNumbers = Array.from({ length: totalPages - 1 }, (_, index) => index + 2);
        const remotePages = await mapWithConcurrency(
          pageNumbers,
          OPTIMIZED_ATTENDANCE_CONCURRENCY,
          async (page) => {
            const payload = await requestPage(page);
            const pageInfo = extractPagination(payload, page, OPTIMIZED_ATTENDANCE_LIMIT);
            if (pageInfo.currentPage !== page || pageInfo.totalPages !== totalPages) {
              failIncompleteAttendance(
                `Kronos attendance pagination changed at page ${page}.`,
                "KRONOS_ATTENDANCE_PAGINATION_INVALID",
              );
            }
            if (!payload.data.length) {
              failIncompleteAttendance(
                `Kronos attendance returned an empty page ${page} of ${totalPages}.`,
              );
            }
            if(!strictPage(payload,page))kpiPaginationVerified=false;
            return { page, rows: payload.data };
          },
        );
        for (const part of remotePages) resultPages[part.page - 1] = part.rows;

        const allRows = resultPages.flat();
        const expected = Number(firstInfo.totalRecords);
        if (Number.isSafeInteger(expected) && expected >= 0 && allRows.length !== expected) {
          failIncompleteAttendance(
            `Kronos attendance returned ${allRows.length} rows, expected ${expected}.`,
          );
        }

        const minimalRows = allRows.map((row) => ({
          gy_tracker_id: firstDefinedValue(row, ["gy_tracker_id", "tracker.gy_tracker_id"]),
          gy_emp_code: firstDefinedValue(row, [
            "gy_emp_code", "employee.gy_emp_code", "employee_code", "sibs_id",
          ]),
          gy_emp_id: firstDefinedValue(row, [
            "gy_emp_id", "employee.gy_emp_id", "employee_id",
          ]),
          gy_acc_id: firstDefinedValue(row, [
            "gy_acc_id", "gy_account_id", "account_id", "account.gy_acc_id",
          ]),
          gy_tracker_date: firstDefinedValue(row, [
            "gy_tracker_date", "tracker.gy_tracker_date",
          ]),
          gy_tracker_login: firstDefinedValue(row, [
            "gy_tracker_login", "tracker.gy_tracker_login",
          ]),
          gy_tracker_logout: firstDefinedValue(row, [
            "gy_tracker_logout", "tracker.gy_tracker_logout",
          ]),
          gy_tracker_status: firstDefinedValue(row, [
            "gy_tracker_status", "tracker.gy_tracker_status",
          ]),
          // Private, bounded scalar evidence for Employee KPI. Never expose raw API payloads.
          kpiIdentityCodes: ["gy_emp_code", "employee.gy_emp_code", "employee_code", "sibs_id"].map(p=>normalizeTrackerEmployeeUid(getValueByPath(row,p))).filter(Boolean),
          kpiIdentityIds: ["gy_emp_id", "employee.gy_emp_id", "employee_id"].map(p=>getValueByPath(row,p)).filter(v=>v!=null&&cleanText(v)!=="").map(String),
          kpiAccountIds: ["gy_acc_id", "gy_account_id", "account_id", "account.gy_acc_id"].map(p=>getValueByPath(row,p)).filter(v=>v!=null&&cleanText(v)!=="").map(String),
          kpiWorkDate: firstDefinedValue(row,["gy_tracker_date","tracker.gy_tracker_date","tracker_date","work_date"]),
          kpiLoginAt: firstDefinedValue(row,["gy_tracker_login","tracker.gy_tracker_login","tracker_login","login"]),
          kpiLogoutAt: firstDefinedValue(row,["gy_tracker_logout","tracker.gy_tracker_logout","tracker_logout","logout"]),
          kpiStatus: firstDefinedValue(row,["gy_tracker_status","tracker.gy_tracker_status","tracker_status","status"]),
          kpiMappedValues: captureKpiDurationEvidence(row,paths,trackerDurationCandidatePaths),
          // Audit only: do not silently change the existing presence policy.
          evidence_work_hours: firstDefinedValue(row, ["gy_tracker_wh", "tracker.gy_tracker_wh", "gy_tracker_ath", "tracker.gy_tracker_ath", "worked_hours", "total_hours", "work_hours"]),
        }));
        const result = {
          sourceRows: allRows.length,
          rows: minimalRows,
          requestCount: totalPages,
          kpiPaginationVerified:kpiPaginationVerified&&allRows.length===expected,
        };
        if(!employeeKpiEvidence||result.kpiPaginationVerified)rememberAttendanceCache(key, result);
        return result;
      })();
      attendanceInFlight.set(key, { promise: pending, from, to, forceRefresh });
      pending.finally(() => attendanceInFlight.delete(key)).catch(() => {});
    }
    const waitStarted = Date.now();
    dataset = await pending;
    if (sharedPending) sharedWaitMs = Date.now() - waitStarted;
  }

  if(employeeKpiEvidence&&dataset.kpiPaginationVerified!==true)failIncompleteAttendance("Kronos attendance pagination is not verified for Employee KPI.","KRONOS_ATTENDANCE_PAGINATION_INVALID");
  const employeeSet = new Set(allowedUids);
  const matching = dataset.rows.filter((row) => {
    const rowAccountId = Number(firstDefinedValue(row, [
      "gy_acc_id", "gy_account_id", "account_id", "account.gy_acc_id",
    ]));
    const employeeUid = normalizeTrackerEmployeeUid(firstDefinedValue(row, [
      "gy_emp_code", "employee.gy_emp_code", "employee_code", "sibs_id",
    ]));
    const day = normalizeDate(firstDefinedValue(row, [
      "gy_tracker_date", "tracker.gy_tracker_date", "gy_tracker_login",
    ]));
    return rowAccountId === accountId && employeeSet.has(employeeUid) &&
      day && day >= from && day <= to;
  });

  const sourceRowsForRange = dataset.rows.filter((row) => {
    const day = normalizeDate(firstDefinedValue(row, [
      "gy_tracker_date", "tracker.gy_tracker_date", "gy_tracker_login",
    ]));
    return day && day >= from && day <= to;
  }).length;

  const normalized = aggregateTrackerEmployeeDays(matching, allowedUids);
  const unresolvedEmployeeUids = new Set();
  if (employeeKpiEvidence) {
    const evidence = new Map();
    const byInternalId = new Map(Object.entries(employeeIdentityIds).filter(([uid,id])=>employeeSet.has(uid)&&Number.isSafeInteger(Number(id))&&Number(id)>0).map(([uid,id])=>[Number(id),uid]));
    for (const row of dataset.rows) {
      const codes=row.kpiIdentityCodes??[], ids=row.kpiIdentityIds??[];
      const candidates=new Set([...codes.filter(uid=>employeeSet.has(uid)), ...ids.map(id=>byInternalId.get(Number(id))).filter(Boolean)]);
      if(!candidates.size)continue;
      const day=normalizeDate(row.kpiWorkDate);
      if(!day||!Number.isFinite(Date.parse(day))||new Date(Date.parse(day)).toISOString().slice(0,10)!==day){for(const uid of candidates)unresolvedEmployeeUids.add(uid);continue;}
      if(day<from||day>to)continue;
      const record={trackerId:row.gy_tracker_id??null,loginAt:row.kpiLoginAt??null,logoutAt:row.kpiLogoutAt??null,status:row.kpiStatus??null,identityCodes:codes,identityIds:ids,accountIds:row.kpiAccountIds??[],mappedValues:row.kpiMappedValues??{}};
      for(const uid of candidates){const key=`${uid}|${day}`;if(!evidence.has(key))evidence.set(key,[]);evidence.get(key).push(record);}
    }
    const byKey = new Map(normalized.map(r=>[`${r.employeeUid}|${r.workDate}`,r]));
    for(const [key, records] of evidence) {
      const found=byKey.get(key);
      if(found) found.employeeKpiEvidence=records;
      else {const [employeeUid,workDate]=key.split("|");normalized.push({employeeUid,workDate,trackerRowCount:records.length,employeeKpiEvidence:records});}
    }
  }
  return {
    rows: normalized,
    ...(employeeKpiEvidence?{employeeKpiUnresolvedEmployeeUids:[...unresolvedEmployeeUids]}:{}),
    sourceRows: sourceRowsForRange,
    accountMatchedRows: matching.length,
    requestCount: cacheStatus || sharedPending ? 0 : dataset.requestCount,
    attendancePartitions: [{dateFrom: from, dateTo: to, cacheStatus: cacheStatus || (sharedPending ? "SHARED_INFLIGHT" : "MISS"), sharedWaitMs, queueWaitMs, elapsedMs: Date.now() - startedAt, remoteRequests: cacheStatus || sharedPending ? 0 : dataset.requestCount}],
    sourceEndpoint: OPTIMIZED_ATTENDANCE_ENDPOINT,
    rawSourceEndpoint: null,
    fetchMode: "OPTIMIZED_DATE_FILTERED_ATTENDANCE",
  };
}

// Sunday-Saturday partitions are non-overlapping. Fetch newest first, so a
// wide request never owns the entire account window while a week is waiting.
// The caller still gets a complete result or a failure, never partial evidence.
export function attendanceDatePartitions(dateFrom, dateTo) {
  const from = normalizeDate(dateFrom), to = normalizeDate(dateTo);
  const valid = day => day && Number.isFinite(Date.parse(day)) && new Date(Date.parse(day)).toISOString().slice(0,10) === day;
  if (!valid(from) || !valid(to) || from > to) {
    failIncompleteAttendance("Valid attendance dates are required.", "KRONOS_ATTENDANCE_FILTER_INVALID");
  }
  const parts = [];
  let cursor = from;
  while (cursor <= to) {
    const start = new Date(`${cursor}T00:00:00Z`);
    const end = new Date(start.getTime() + (6 - start.getUTCDay()) * 86400000).toISOString().slice(0,10);
    const dateTo = end < to ? end : to;
    parts.push({dateFrom:cursor, dateTo});
    cursor = new Date(Date.parse(dateTo) + 86400000).toISOString().slice(0,10);
  }
  return parts.reverse();
}

export async function getKronosOptimizedAttendanceEmployeeDayRows(options = {}) {
  const parts = attendanceDatePartitions(options.dateFrom, options.dateTo);
  if (parts.length === 1) return getKronosAttendancePartition(options);
  const result = {rows: [], sourceRows: 0, requestCount: 0, accountMatchedRows: 0,
    sourceEndpoint: OPTIMIZED_ATTENDANCE_ENDPOINT, rawSourceEndpoint:null,
    fetchMode:"OPTIMIZED_DATE_FILTERED_ATTENDANCE", attendancePartitions: []};
  for (const part of parts) {
    const data = await getKronosAttendancePartition({...options,...part});
    result.rows.push(...data.rows);
    for (const key of ["sourceRows","requestCount","accountMatchedRows"]) result[key] += data[key] || 0;
    result.attendancePartitions.push(...(data.attendancePartitions || []));
    if(options.employeeKpiEvidence) result.employeeKpiUnresolvedEmployeeUids=[...new Set([...(result.employeeKpiUnresolvedEmployeeUids??[]),...(data.employeeKpiUnresolvedEmployeeUids??[])])];
  }
  result.rows.sort((a,b)=>a.workDate.localeCompare(b.workDate)||a.employeeUid.localeCompare(b.employeeUid));
  return result;
}
