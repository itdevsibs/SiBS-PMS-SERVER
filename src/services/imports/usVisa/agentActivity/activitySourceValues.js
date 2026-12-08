// Source-aware conversions without changing shared import semantics.
import { toDateTimeValue, toDurationSecondsValue } from "../../shared/valueConversionService.js";
export function durationForCell(value, cell) {
  const fmt = String(cell?.numFmt || "").replace(/"[^"]*"/g, "");
  if (typeof value === "number" && /\[h+\]|\[m+\]|\[s+\]|h+:m+|m+:s+/i.test(fmt)) {
    return value >= 0 && Number.isFinite(value) ? {ok:true,value:Math.round(value*86400*10000)/10000} : toDurationSecondsValue(value);
  }
  // Numeric values without an elapsed-time format have ambiguous units. Do not guess.
  if (typeof value === "number" && value !== 0) return {ok:false,value:null,errorCode:"DURATION_UNIT_UNVERIFIED",message:"Numeric duration has no verified elapsed-time format."};
  return toDurationSecondsValue(value);
}
export function timestampForSource(value, date) {
  if (typeof value === "number" && value>=0 && value<1) {if(!date)return {ok:false,value:null,errorCode:"DATE_REQUIRED_FOR_CLOCK",message:"Excel clock requires date"};const seconds=Math.round(value*86400);if(seconds>=86400)return {ok:false,value:null,errorCode:"INVALID_DATETIME",message:"Clock outside day"};value=[Math.floor(seconds/3600),Math.floor(seconds%3600/60),seconds%60].map(x=>String(x).padStart(2,"0")).join(":");}
  if (typeof value === "string" && /^\d{1,2}:\d{2}(?::\d{2})?$/.test(value.trim())) {
    if (!date) return {ok:false,value:null,errorCode:"DATE_REQUIRED_FOR_CLOCK",message:"A clock time requires a source date."};
    const [h,m,s=0]=value.trim().split(":").map(Number);if(h>23||m>59||s>59)return {ok:false,value:null,errorCode:"INVALID_DATETIME",message:"Invalid source clock"};
    return toDateTimeValue(`${date} ${value.trim()}`);
  }
  if (typeof value === "string") {
    const iso=value.trim().match(/^(\d{4}-\d{2}-\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
    if(iso && (!classifyPeriod(iso[1],iso[1]) || (iso[2]!==undefined && (+iso[2]>23||+iso[3]>59||+(iso[4]||0)>59)))) return {ok:false,value:null,errorCode:"INVALID_DATETIME",message:"Invalid source timestamp"};
  }
  return toDateTimeValue(value);
}
export function durationCell(workbook, sheetName, excelRowNumber, headers, name) {
  const header = headers.find(h => h.sourceHeader.trim().toLowerCase().replace(/\s+/g," ") === String(name).trim().toLowerCase().replace(/\s+/g," "));
  return header ? workbook.getWorksheet(sheetName)?.getRow(excelRowNumber)?.getCell(header.columnNumber) : null;
}
export function classifyPeriod(from, to) {
  const valid = d => /^\d{4}-\d{2}-\d{2}$/.test(String(d||"")) && Number.isFinite(Date.parse(d+"T00:00:00Z")) && new Date(d+"T00:00:00Z").toISOString().slice(0,10)===d;
  if (!valid(from)||!valid(to)||from>to) return null;
  if (from===to) return "DAILY";
  const start=new Date(from+"T00:00:00Z"), end=new Date(to+"T00:00:00Z");
  if (start.getUTCDate()===1 && start.getUTCMonth()===end.getUTCMonth() && start.getUTCFullYear()===end.getUTCFullYear() && new Date(Date.UTC(end.getUTCFullYear(),end.getUTCMonth()+1,0)).getUTCDate()===end.getUTCDate()) return "MONTHLY";
  if (start.getUTCDay()===0 && (end-start)/86400000===6) return "WEEKLY";
  return "CUSTOM_RANGE";
}

// Logged in is an enclosing wall-clock range, not the individual browser session.
// UTC arithmetic here is only a timezone-independent representation of local clocks.
const DAY_SECONDS = 86400;
const BOUNDARY_TOLERANCE_SECONDS = 1;
const LOCAL_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}[ T]\d{1,2}:\d{2}(?::\d{2})?$/;
const CLOCK_PATTERN = /^\d{1,2}:\d{2}(?::\d{2})?$/;
const blank = value => value == null || String(value).trim() === "";
const wallSeconds = value => Date.parse(value.replace(" ", "T") + "Z") / 1000;
const wallTimestamp = seconds => new Date(seconds * 1000).toISOString().slice(0, 19).replace("T", " ");
const rangeFailure = (fieldName, errorCode, message) => ({ok:false, value:null, fieldName, errorCode, message});

function strictWallTimestamp(value) {
  if (typeof value !== "string" || !LOCAL_TIMESTAMP_PATTERN.test(value.trim())) return null;
  const [date, clock] = value.trim().split(/[ T]/);
  if (!classifyPeriod(date, date)) return null;
  const [h, m, s = 0] = clock.split(":").map(Number);
  if (h > 23 || m > 59 || s > 59) return null;
  return Date.parse(date + "T00:00:00Z") / 1000 + h * 3600 + m * 60 + s;
}

function sessionClock(value) {
  const clock = (typeof value === "number" && value >= 0 && value < 1) ||
    (typeof value === "string" && CLOCK_PATTERN.test(value.trim()));
  if (clock) {
    const result = timestampForSource(value, "2000-01-01");
    if (result.ok && result.value) return {clock: wallSeconds(result.value) - Date.UTC(2000, 0, 1) / 1000};
    return null;
  }
  const absolute = strictWallTimestamp(value);
  return Number.isFinite(absolute) ? {absolute} : null;
}

function firstClockAtOrAfter(clock, lower) {
  return Math.ceil((lower - clock) / DAY_SECONDS) * DAY_SECONDS + clock;
}

export function resolveLoggedInSession({loggedIn, login, logout, durationResult, explicitDate = null}) {
  // Require two complete ISO local timestamps separated by a spaced dash.
  const parts = typeof loggedIn === "string" ? loggedIn.trim().split(/\s+[-–—]\s+/) : [];
  const rangeStart = parts.length === 2 ? strictWallTimestamp(parts[0]) : null;
  const rangeEnd = parts.length === 2 ? strictWallTimestamp(parts[1]) : null;
  if (!Number.isFinite(rangeStart) || !Number.isFinite(rangeEnd) || rangeEnd < rangeStart) {
    return rangeFailure("production_date", "LOGIN_RANGE_INVALID", "Logged in must contain a valid chronological local date-time range.");
  }
  if (blank(login) || blank(logout) || (durationResult.ok && durationResult.value === null)) {
    const missing = [blank(login) ? "Login" : null, blank(logout) ? "Logout" : null,
      durationResult.ok && durationResult.value === null ? "Duration" : null].filter(Boolean);
    return rangeFailure(blank(login) ? "start_at" : blank(logout) ? "end_at" : "duration_seconds",
      "LOGIN_SESSION_DETAILS_MISSING", `Individual session requires ${missing.join(", ")}; Logged in alone is insufficient.`);
  }
  const duration = durationResult.value;
  if (!durationResult.ok || !Number.isFinite(duration) || duration < 0) {
    return rangeFailure("duration_seconds", "LOGIN_SESSION_DURATION_INVALID", durationResult.message || "A finite nonnegative session duration is required.");
  }
  const start = sessionClock(login), end = sessionClock(logout);
  if (!start || !end) return rangeFailure(!start ? "start_at" : "end_at", "LOGIN_SESSION_CLOCK_INVALID", "Invalid individual session timestamp.");
  const lower = rangeStart - BOUNDARY_TOLERANCE_SECONDS;
  const upper = rangeEnd + BOUNDARY_TOLERANCE_SECONDS;
  // Narrow the possible start window using duration and any explicitly dated logout.
  // This avoids unbounded iteration over malformed multi-day ranges.
  let minStart = lower, maxStart = upper - Math.max(0, duration - 1);
  if (end.absolute !== undefined) {
    minStart = Math.max(minStart, end.absolute - duration - 1);
    maxStart = Math.min(maxStart, end.absolute - duration + 1);
  }
  if (!blank(explicitDate)) {
    const date = String(explicitDate).trim();
    if (!classifyPeriod(date, date)) return rangeFailure("production_date", "LOGIN_SESSION_DATE_INVALID", "Explicit Date must be a valid source date.");
    const day = Date.parse(date + "T00:00:00Z") / 1000;
    minStart = Math.max(minStart, day);
    maxStart = Math.min(maxStart, day + DAY_SECONDS - 1);
  }
  // For two clocks the elapsed duration fixes the day offset. Candidate starts
  // repeat every 24 hours; checking at most the first two proves uniqueness.
  const candidates = [];
  const firstStart = start.absolute ?? firstClockAtOrAfter(start.clock, minStart);
  for (let i = 0; i < (start.absolute === undefined ? 2 : 1); i++) {
    const a = firstStart + i * DAY_SECONDS;
    if (a < minStart || a > maxStart) continue;
    const minEnd = Math.max(a, a + duration - 1, lower);
    const maxEnd = Math.min(a + duration + 1, upper);
    const b = end.absolute ?? firstClockAtOrAfter(end.clock, minEnd);
    if (b >= minEnd && b <= maxEnd) candidates.push({startAt:wallTimestamp(a), endAt:wallTimestamp(b)});
  }
  if (candidates.length > 1) return rangeFailure("production_date", "LOGIN_SESSION_DATE_AMBIGUOUS", "More than one individual session fits the Logged in range and duration.");
  if (candidates.length === 0) return rangeFailure("production_date", "LOGIN_SESSION_RANGE_MISMATCH", "Individual Login, Logout and Duration do not reconcile with the Logged in range (one-second tolerance).");
  const session = candidates[0];
  return {ok:true, value:{...session, productionDate:session.startAt.slice(0,10)}};
}
