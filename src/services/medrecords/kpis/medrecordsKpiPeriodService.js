import { MedRecordsError } from '../../imports/medrecords/medrecordsErrors.js';
import { validateDate } from '../../imports/medrecords/medrecordsValidation.js';

const DATE_ONLY_RX = /^\d{4}-\d{2}-\d{2}$/;
const YEAR_MONTH_RX = /^\d{4}-\d{2}$/;

function addDaysUtcDateOnly(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function daysInMonthUtc(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function formatUtcDateInTimeZone(utcDate, timeZone) {
  if (timeZone === 'UTC-05:00' || timeZone === 'EST') {
    const shifted = new Date(utcDate.getTime() - 5 * 3600 * 1000);
    return shifted.toISOString().slice(0, 19).replace('T', ' ');
  }
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = Object.fromEntries(fmt.formatToParts(utcDate).map((p) => [p.type, p.value]));
  const hr = parts.hour === '24' ? '00' : parts.hour;
  return `${parts.year}-${parts.month}-${parts.day} ${hr}:${parts.minute}:${parts.second}`;
}

/**
 * Technical DST-aware timezone converter (reusable FrontSteps Intl.DateTimeFormat 3-step convergence).
 * Supports fixed 'UTC-05:00' and any IANA timezone (e.g. 'America/New_York').
 */
export function zonedDateTimeToUtcDate({ year, month, day, hour = 0, minute = 0, second = 0 }, timeZone) {
  if (timeZone === 'UTC-05:00' || timeZone === 'EST') {
    return new Date(Date.UTC(year, month - 1, day, hour + 5, minute, second));
  }
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  let utcMs = Date.UTC(year, month - 1, day, hour, minute, second);
  const targetMs = utcMs;
  for (let i = 0; i < 3; i += 1) {
    const parts = Object.fromEntries(fmt.formatToParts(new Date(utcMs)).map((p) => [p.type, p.value]));
    const hr = parts.hour === '24' ? 0 : Number(parts.hour);
    const zonedMs = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      hr,
      Number(parts.minute),
      Number(parts.second),
    );
    const diff = targetMs - zonedMs;
    if (diff === 0) break;
    utcMs += diff;
  }
  return new Date(utcMs);
}

/**
 * Resolves deterministic half-open [start_inclusive, end_exclusive) reporting bounds.
 * Uses SOURCE_LOCAL_UNVERIFIED unless a verified source_timezone + reporting_timezone are supplied.
 */
export function resolveMedRecordsPeriod({
  granularity = 'custom',
  date = null,
  month = null,
  weekStartDate = null,
  weekStartConvention = 'PROVISIONAL_MONDAY_ISO',
  startDate = null,
  endDate = null,
  verifiedTimezone = null,
  sourceTimezone = null,
  cutoffHour = 0,
  cutoffMinute = 0,
} = {}) {
  const normGranularity = String(granularity || 'custom').toLowerCase().trim();
  let startDay;
  let endExclusiveDay;
  let weekBasis = null;

  if (normGranularity === 'daily') {
    validateDate(date, true);
    startDay = date;
    endExclusiveDay = addDaysUtcDateOnly(date, 1);
  } else if (normGranularity === 'monthly') {
    if (typeof month !== 'string' || !YEAR_MONTH_RX.test(month)) {
      throw new MedRecordsError('INVALID_COVERAGE');
    }
    const [yStr, mStr] = month.split('-');
    const year = Number(yStr);
    const mon = Number(mStr);
    if (mon < 1 || mon > 12) {
      throw new MedRecordsError('INVALID_COVERAGE');
    }
    startDay = `${yStr}-${mStr}-01`;
    const lastDay = daysInMonthUtc(year, mon);
    endExclusiveDay = addDaysUtcDateOnly(`${yStr}-${mStr}-${String(lastDay).padStart(2, '0')}`, 1);
  } else if (normGranularity === 'weekly') {
    if (!['PROVISIONAL_MONDAY_ISO', 'EXPLICIT_SUNDAY', 'EXPLICIT_MONDAY'].includes(weekStartConvention)) {
      throw new MedRecordsError('INVALID_COVERAGE');
    }
    validateDate(weekStartDate, true);
    const d = new Date(`${weekStartDate}T00:00:00Z`);
    const dayOfWeek = d.getUTCDay();
    if ((weekStartConvention === 'EXPLICIT_MONDAY' || weekStartConvention === 'PROVISIONAL_MONDAY_ISO') && dayOfWeek !== 1) {
      throw new MedRecordsError('INVALID_COVERAGE');
    }
    if (weekStartConvention === 'EXPLICIT_SUNDAY' && dayOfWeek !== 0) {
      throw new MedRecordsError('INVALID_COVERAGE');
    }
    startDay = weekStartDate;
    endExclusiveDay = addDaysUtcDateOnly(weekStartDate, 7);
    weekBasis = weekStartConvention;
  } else if (normGranularity === 'custom') {
    if (typeof startDate !== 'string' || !DATE_ONLY_RX.test(startDate)) {
      throw new MedRecordsError('INVALID_COVERAGE');
    }
    validateDate(startDate, true);
    startDay = startDate;
    validateDate(endDate, true);
    if (endDate < startDate) {
      throw new MedRecordsError('INVALID_COVERAGE');
    }
    endExclusiveDay = addDaysUtcDateOnly(endDate, 1);
  } else {
    throw new MedRecordsError('INVALID_COVERAGE');
  }

  let startInclusive = `${startDay} 00:00:00`;
  let endExclusive = `${endExclusiveDay} 00:00:00`;
  let dateBasis = 'SOURCE_LOCAL_UNVERIFIED';

  if (verifiedTimezone && sourceTimezone) {
    const [sy, sm, sd] = startDay.split('-').map(Number);
    const [ey, em, ed] = endExclusiveDay.split('-').map(Number);
    const startUtc = zonedDateTimeToUtcDate(
      { year: sy, month: sm, day: sd, hour: Number(cutoffHour || 0), minute: Number(cutoffMinute || 0), second: 0 },
      verifiedTimezone,
    );
    const endUtc = zonedDateTimeToUtcDate(
      { year: ey, month: em, day: ed, hour: Number(cutoffHour || 0), minute: Number(cutoffMinute || 0), second: 0 },
      verifiedTimezone,
    );
    startInclusive = formatUtcDateInTimeZone(startUtc, sourceTimezone);
    endExclusive = formatUtcDateInTimeZone(endUtc, sourceTimezone);
    dateBasis = 'VERIFIED_REPORTING_TIMEZONE';
  }

  return {
    granularity: normGranularity,
    start_inclusive: startInclusive,
    end_exclusive: endExclusive,
    start_date: startDay,
    end_date_inclusive: addDaysUtcDateOnly(endExclusiveDay, -1),
    end_date_exclusive: endExclusiveDay,
    timezone: verifiedTimezone || null,
    source_timezone: sourceTimezone || null,
    date_basis: dateBasis,
    ...(weekBasis ? { week_start_basis: weekBasis } : {}),
  };
}
