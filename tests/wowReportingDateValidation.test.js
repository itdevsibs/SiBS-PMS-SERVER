import test from 'node:test';
import assert from 'node:assert/strict';
import { validateWowReportingDates, wowManilaToday } from '../src/services/kpi/usVisa/wowReportingDateValidation.js';
import { resolveCallKpiDateRange, getCallKpiPeriodBucket } from '../src/services/kpi/usVisa/calls/callKpiService.js';
import { applyProgressiveWeekWindow } from '../src/services/kpi/usVisa/progressiveWeekWindow.js';

test('Manila reporting day advances at Philippine midnight, not UTC midnight',()=>{
 assert.equal(wowManilaToday(new Date('2026-12-12T15:59:59Z')),'2026-12-12');
 assert.equal(wowManilaToday(new Date('2026-12-12T16:00:00Z')),'2026-12-13');
});
test('weekly anchors are calendar selections, retain six full weeks and reject future/impossible dates',()=>{
 for(const d of ['2026-12-13','2026-12-06','2026-01-04']) assert.doesNotThrow(()=>validateWowReportingDates('weekly',{referenceDate:d},'2026-12-17'));
 assert.throws(()=>validateWowReportingDates('weekly',{referenceDate:'2026-12-20'},'2026-12-17'),{code:'INVALID_REFERENCE_DATE'});
 assert.throws(()=>validateWowReportingDates('weekly',{referenceDate:'2026-02-30'},'2026-12-17'),{code:'INVALID_REFERENCE_DATE'});
 const range=resolveCallKpiDateRange({referenceDate:'2026-12-13',maxDate:'2026-12-16',period:'weekly'});
 assert.deepEqual(range,{dateFrom:'2026-11-08',dateTo:'2026-12-19',referenceDate:'2026-12-13'});
 const resolved={...range,period:'weekly'};
 assert.deepEqual(applyProgressiveWeekWindow(resolved,{weekFrom:'2026-12-13',weekTo:'2026-12-19'}).progressiveWeek,{dateFrom:'2026-12-13',dateTo:'2026-12-19'});
 assert.equal(getCallKpiPeriodBucket(new Date('2026-12-27T00:00:00Z'),'weekly').key,'2027-W01');
});
test('custom daily requires real chronological nonfuture dates; other periods retain compatibility',()=>{
 assert.doesNotThrow(()=>validateWowReportingDates('custom',{from:'2026-12-17',to:'2026-12-17'},'2026-12-17'));
 assert.throws(()=>validateWowReportingDates('custom',{from:'2026-12-16'},'2026-12-17'),{code:'INVALID_CUSTOM_DATE_RANGE'});
 assert.throws(()=>validateWowReportingDates('custom',{from:'2026-02-30',to:'2026-03-01'},'2026-12-17'),{code:'INVALID_CUSTOM_DATE_RANGE'});
 assert.throws(()=>validateWowReportingDates('custom',{from:'2026-12-16',to:'2026-12-18'},'2026-12-17'),{code:'INVALID_DATE_RANGE'});
 assert.throws(()=>validateWowReportingDates('custom',{from:'2026-12-17',to:'2026-12-16'},'2026-12-17'),{code:'INVALID_DATE_RANGE'});
 for(const period of ['monthly','quarterly','annually']) assert.doesNotThrow(()=>validateWowReportingDates(period,{referenceDate:'2026-12-17'},'2026-12-17'));
});
