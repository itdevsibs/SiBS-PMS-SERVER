import { parseCallKpiDateOnly } from './calls/callKpiService.js';

const manilaFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit' });
export function wowManilaToday(now = new Date()) {
  const parts = Object.fromEntries(manilaFormatter.formatToParts(now).map(({type,value}) => [type,value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}
function reject(code, message) { throw Object.assign(new Error(message), { code, status:400 }); }
// Preserve legacy period support and default/implicit latest requests. Explicit
// weekly anchors need not have imported rows on the anchor itself.
export function validateWowReportingDates(period, query, today = wowManilaToday()) {
  if (period === 'weekly') {
    const reference = query.referenceDate || query.reference;
    if (reference != null && reference !== '' && (typeof reference !== 'string' || !parseCallKpiDateOnly(reference) || reference.trim() > today)) {
      reject('INVALID_REFERENCE_DATE', 'Select a valid current or historical reporting week in Philippine time.');
    }
  } else if (period === 'custom') {
    const from = query.from || query.dateFrom, to = query.to || query.dateTo;
    if (typeof from !== 'string' || typeof to !== 'string' || !parseCallKpiDateOnly(from) || !parseCallKpiDateOnly(to)) reject('INVALID_CUSTOM_DATE_RANGE','Custom reporting requires both valid From and To dates.');
    if (from.trim() > to.trim() || to.trim() > today) reject('INVALID_DATE_RANGE','Select a chronological daily range ending no later than today in Philippine time.');
  }
}
