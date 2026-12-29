import test from 'node:test';
import assert from 'node:assert/strict';
import { mapAgentActivityRow, mapAgentActivityIdentity } from '../src/services/imports/usVisa/agentActivity/agentActivityMapper.js';
import { agentActivityValidationErrors } from '../src/services/imports/usVisa/agentActivity/agentActivityValidator.js';
import { createAgentActivityIdentityHash, createAgentActivityContentHash } from '../src/services/imports/usVisa/agentActivity/agentActivityHashService.js';
import { classifyPreparedChunkRows } from '../src/services/imports/usVisa/importChunkClassifier.js';

const base = { 'Agent Name':'Test Agent', 'Logged in':'2026-10-01 12:21:26 - 2026-10-01 13:22:55', Login:'12:21:26', Logout:'13:22:55', Duration:'01:01:29', 'Logout reason':'Request timeout' };
const options = {sourceSystem:'FUSECOM', sheetName:'Login Details', dataGrain:'AGENT_LOGIN_SESSION', sourceTimezone:'Asia/Manila', excelRowNumber:10};
function map(row=base, extra={}) {return mapAgentActivityRow(row,{...options,...extra});}
function errors(m, grain=options.dataGrain) {return [...m.conversionErrors,...agentActivityValidationErrors(m.mappedRow,grain,m.conversionErrors)];}
function accepted(row, extra={}) {const m=map(row,extra);assert.deepEqual(errors(m,extra.dataGrain),[]);return m.mappedRow;}
function rejects(row, code) {const m=map(row);assert.equal(m.conversionErrors[0]?.errorCode,code);assert.equal(errors(m).length,1);assert.equal(m.mappedRow.start_at,null);return m;}

test('FuseCom and FuseNet retain source range, actual individual timestamps and production date',()=>{
 for(const sourceSystem of ['FUSECOM','FUSENET']){
  const m=map(base,{sourceSystem});assert.deepEqual(errors(m),[]);
  assert.deepEqual(m.rowJson,base);assert.notEqual(m.rowJson,base);
  const r=m.mappedRow;assert.equal(r.production_date,'2026-10-01');assert.equal(r.start_at,'2026-10-01 12:21:26');assert.equal(r.end_at,'2026-10-01 13:22:55');assert.equal(r.duration_seconds,3689);assert.equal(r.logged_in_raw,base['Logged in']);assert.equal(r.interval_role,'SESSION_ENVELOPE');assert.equal(r.data_quality_status,'VALID');assert.equal(r.status_raw,'Request timeout');assert.equal(r.source_timezone,'Asia/Manila');assert.equal(mapAgentActivityIdentity(base,sourceSystem).agentName,'Test Agent');
 }
});
test('shared enclosing range does not collapse distinct overlapping individual sessions',()=>{
 const common={...base,'Logged in':'2026-10-01 12:38:01 - 2026-10-01 14:11:31'};
 const values=[['12:38:01','12:53:52','00:15:51'],['12:38:43','12:39:02','00:00:19'],['12:39:03','12:39:08','00:00:05'],['12:39:13','14:11:31','01:32:18']];
 const rows=values.map(([Login,Logout,Duration])=>accepted({...common,Login,Logout,Duration},{sourceSystem:'FUSENET'}));
 rows.forEach((r,i)=>{assert.equal(r.start_at,`2026-10-01 ${values[i][0]}`);assert.equal(r.end_at,`2026-10-01 ${values[i][1]}`);});
 const prepared=rows.map(r=>({isValid:true,rowHash:createAgentActivityIdentityHash(r),contentHash:createAgentActivityContentHash(r)}));
 assert.equal(new Set(prepared.map(r=>r.rowHash)).size,4);
 assert.deepEqual(classifyPreparedChunkRows({rows:[...prepared,prepared[0]]}).map(r=>r.classification),['NEW','NEW','NEW','NEW','DUPLICATE_ROW']);
});
test('overnight session and a next-day individual session within an overnight range',()=>{
 const overnight={...base,'Logged in':'2026-10-26 23:09:21 - 2026-10-27 00:01:01',Login:'23:09:21',Logout:'00:01:01',Duration:'00:51:40'};
 const r=accepted(overnight);assert.equal(r.production_date,'2026-10-26');assert.equal(r.end_at,'2026-10-27 00:01:01');assert.equal(r.duration_seconds,3100);
 const next=accepted({...overnight,Login:'00:00:01',Logout:'00:01:01',Duration:'00:01:00'});assert.equal(next.production_date,'2026-10-27');
});
test('one-second range boundary tolerance preserves raw session; two seconds fails',()=>{
 const r=accepted({...base,Logout:'13:22:56',Duration:'01:01:30'});assert.equal(r.end_at,'2026-10-01 13:22:56');assert.equal(r.duration_seconds,3690);
 rejects({...base,Logout:'13:22:57',Duration:'01:01:31'},'LOGIN_SESSION_RANGE_MISMATCH');
});
test('Excel numeric clock and elapsed duration values preserve expected values',()=>{
 const r=accepted({...base,Login: (12*3600+21*60+26)/86400,Logout:(13*3600+22*60+55)/86400,Duration:3689/86400},{durationCell:()=>({numFmt:'[hh]:mm:ss'})});assert.equal(r.start_at,'2026-10-01 12:21:26');assert.equal(r.duration_seconds,3689);
 rejects({...base,Duration:3689},'LOGIN_SESSION_DURATION_INVALID');
});
test('incomplete session is rejected, no date or interval fabricated; root cause only',()=>{
 const m=rejects({...base,Login:null,Logout:null,Duration:null},'LOGIN_SESSION_DETAILS_MISSING');assert.match(m.conversionErrors[0].message,/Login, Logout, Duration/);
 assert.equal(m.mappedRow.production_date,null);assert.equal(m.mappedRow.end_at,null);assert.equal(m.mappedRow.data_quality_status,'INCOMPLETE');
 assert.equal(classifyPreparedChunkRows({rows:[{isValid:errors(m).length===0} ]})[0].classification,'INVALID');
 const missingName=map({...base,'Agent Name':null,Login:null});assert.equal(errors(missingName).length,2);
});
test('malformed, reversed, impossible-date and invalid-clock ranges rejected',()=>{
 for (const range of ['bad','2026-10-01 13:00:00 - 2026-10-01 12:00:00','2026-02-30 12:00:00 - 2026-03-01 13:00:00','2026-10-01 25:00:00 - 2026-10-02 13:00:00','2026-10-01 - 2026-10-02']) rejects({...base,'Logged in':range},'LOGIN_RANGE_INVALID');
 rejects({...base,Login:'24:00:00'},'LOGIN_SESSION_CLOCK_INVALID');
 rejects({...base,Duration:'00:00:01'},'LOGIN_SESSION_RANGE_MISMATCH');
 rejects({...base,Duration:'not a duration'},'LOGIN_SESSION_DURATION_INVALID');
});
test('multi-day ambiguous date rejected; explicit Date and dated logout disambiguate',()=>{
 const multi={...base,'Logged in':'2026-10-01 00:00:00 - 2026-10-03 23:59:59'};
 rejects(multi,'LOGIN_SESSION_DATE_AMBIGUOUS');
 assert.equal(accepted({...multi,Date:'2026-10-02'}).production_date,'2026-10-02');
 assert.equal(accepted({...multi,Logout:'2026-10-02 13:22:55'}).production_date,'2026-10-02');
 rejects({...base,Date:'2026-10-02'},'LOGIN_SESSION_RANGE_MISMATCH');
 rejects({...base,Date:'2026-02-30'},'LOGIN_SESSION_DATE_INVALID');
});
test('midnight zero-duration session remains valid',()=>{
 const r=accepted({...base,'Logged in':'2026-10-01 00:00:00 - 2026-10-01 00:00:00',Login:0,Logout:0,Duration:0});assert.equal(r.start_at,'2026-10-01 00:00:00');assert.equal(r.duration_seconds,0);
});
test('legacy standalone date formats and HeroDash behavior remain unchanged',()=>{
 assert.equal(accepted({...base,'Logged in':'2026-10-01'}).start_at,'2026-10-01 12:21:26');
 assert.equal(accepted({...base,'Logged in':null,Date:'2026-10-01'}).start_at,'2026-10-01 12:21:26');
 assert.equal(accepted({...base,'Logged in':null,Date:'2026-10-01'},{sourceSystem:'HERODASH'}).start_at,'2026-10-01 12:21:26');
 const h=map(base,{sourceSystem:'HERODASH'});assert.equal(h.conversionErrors[0].errorCode,'DATE_REQUIRED_FOR_CLOCK');
 const legacy=map({'Agent Name':'Test Agent',Date:'2026-10-01','Start Time':'09:00:00','End Time':'09:10:00',Duration:'00:10:00',Status:'Available'},{sourceSystem:'HERODASH',dataGrain:'AGENT_ACTIVITY_INTERVAL',sourceTimezone:null});assert.deepEqual(errors(legacy,'AGENT_ACTIVITY_INTERVAL'),[]);assert.equal(legacy.mappedRow.data_quality_status,'TIMEZONE_UNVERIFIED');
});
