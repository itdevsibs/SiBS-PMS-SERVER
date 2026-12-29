import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { mapAgentOccupancyRow, mapAgentOccupancyIdentity } from '../src/services/imports/usVisa/agentOccupancy/agentOccupancyMapper.js';
import { validateCanonicalAgentOccupancyRow } from '../src/services/imports/usVisa/agentOccupancy/agentOccupancyValidator.js';
import { createAgentOccupancyIdentityHash, createAgentOccupancyContentHash } from '../src/services/imports/usVisa/agentOccupancy/agentOccupancyHashService.js';

// Test actual workbook reader/validator/processor using an in-memory worksheet.
// Only unused external IO dependencies are stubbed; no database or API is contacted.
const stubModules = new Map([
  ['exceljs', 'export default {};'],
  ['csv-parse/sync', 'export function parse(){throw Error("Unexpected CSV read");}'],
]);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (stubModules.has(specifier)) return {url: `data:text/javascript,${encodeURIComponent(stubModules.get(specifier))}`, shortCircuit:true};
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.endsWith('/src/config/db.js')) return {format:'module',shortCircuit:true,source:'export const pmsDb={query(){throw Error("Unexpected DB query")}},hrisDb=pmsDb,kronosDb=pmsDb;export const pmsTables={},hrisTables={},kronosTables={};'};
    return next(url, context);
  },
});
let validateWorkbookProfile, getRequiredHeadersForProfile, readWorksheetRows, processAgentOccupancyWorkbook, prepareAgentOccupancyRow;
try {
  ({validateWorkbookProfile, getRequiredHeadersForProfile} = await import('../src/services/imports/usVisa/workbookValidator.js'));
  ({readWorksheetRows} = await import('../src/services/imports/shared/workbookReaderService.js'));
  ({processAgentOccupancyWorkbook,prepareAgentOccupancyRow} = await import('../src/services/imports/usVisa/agentOccupancy/agentOccupancyImportProcessor.js'));
} finally { hooks.deregister(); }

const profileCode='HERODASH_AGENT_OCCUPANCY';
const options={profileCode,fileHash:'a'.repeat(64),taskOrderId:'TO99',reportDateFrom:'2026-10-01',reportDateTo:'2026-10-01'};
const metricHeaders=['Productive login','Available / Idle time','Lunch time','In Training time','Break time','Answered call','AVG calls/hour','AVG talking time (sec)','Wrap-up time','Ringing time','Talking time','Hold time','Inbound time'];
const headers=['Agent login',...metricHeaders];
const values=[.5,.125,1/24,0,0,11,'2.5','89.9091',110/86400,52/86400,989/86400,0,1099/86400];
const source=(rowJson)=>({excelRowNumber:2,rowJson});
function workbook(matrix) {
  const rows=matrix.map((values,i)=>({number:i+1,getCell:n=>({value:values[n-1]??null}),eachCell(_opts,cb){values.forEach((value,j)=>{if(value!==null&&value!==undefined&&value!=='')cb({value},j+1);});}}));
  const sheet={name:'Sheet1',rowCount:rows.length,getRow:n=>rows[n-1],eachRow(_opts,cb){rows.forEach((row,i)=>cb(row,i+1));}};
  return {worksheets:[sheet],getWorksheet:name=>name==='Sheet1'?sheet:null};
}
const mapped=(row,headerList=headers,opts=options)=>mapAgentOccupancyRow(source(row),headerList,opts);
const isValid=(matrix)=>validateWorkbookProfile(workbook(matrix),profileCode);

test('new 14-column HeroDash export and legacy name format pass actual workbook validator',()=>{
  for(const identity of ['Agent login','Agent Login','Agent Name','Agent name','Agent']){
    const r=isValid([[identity,...metricHeaders],['Synthetic Agent',...values]]);
    assert.equal(r.isValid,true,JSON.stringify(r.errors));assert.deepEqual(r.sheets[0].headers,[identity,...metricHeaders]);assert.equal(r.warnings.length,0);
  }
});
test('missing identity, generic Login, or missing metric remains a fatal structural error',()=>{
  for(const h of [metricHeaders,['Login',...metricHeaders],headers.filter(x=>x!=='Hold time')]){
    const r=isValid([h]);assert.equal(r.isValid,false);assert.ok(r.errors.some(e=>e.errorCode==='MISSING_REQUIRED_COLUMN'));
  }
});
test('all 13 metrics preserve source units, original login and raw row',()=>{
  const row=Object.fromEntries(headers.map((h,i)=>[h,['Synthetic Agent',...values][i]]));
  const r=mapped(row);assert.deepEqual(r.conversionErrors,[]);assert.deepEqual(r.rowJson,row);
  const expected={productive_login_seconds:43200,available_idle_seconds:10800,lunch_seconds:3600,in_training_seconds:0,break_seconds:0,answered_sessions:11,avg_calls_per_hour:2.5,avg_talking_seconds:89.9091,wrapup_seconds:110,ringing_seconds:52,talking_seconds:989,hold_seconds:0,inbound_seconds:1099,agent_name_raw:'Synthetic Agent',agent_login:'Synthetic Agent',source_agent_key:'Synthetic Agent',personal_id:null,source_task_order:null,task_order_id:null,production_date:'2026-10-01',report_date_from:'2026-10-01'};
  for(const [key,value] of Object.entries(expected))assert.equal(r.mappedRow[key],value,key);
  assert.equal(validateCanonicalAgentOccupancyRow(r.mappedRow).isValid,true);
  assert.deepEqual(mapAgentOccupancyIdentity(source(row),headers,options),{sourceSystem:'HERODASH',personalId:null,agentLogin:null,agentName:'Synthetic Agent',sourceAgentKey:'Synthetic Agent'});
});
test('legacy name wins; blank legacy name never substitutes login even if sparse row omits the key',()=>{
  const both=['Agent Name',...headers];
  assert.equal(mapped({'Agent Name':'Real Name','Agent login':'Audit Login'},both).mappedRow.source_agent_key,'Real Name');
  for(const row of [{'Agent Name':' ','Agent login':'Audit Login'},{'Agent login':'Audit Login'}]){
    const r=mapped(row,both).mappedRow;assert.equal(r.source_agent_key,null);assert.equal(r.agent_login,'Audit Login');assert.equal(validateCanonicalAgentOccupancyRow(r).isValid,false);
  }
  assert.equal(mapped({'Agent login':' '}).mappedRow.source_agent_key,null);
});
test('case-normalized header objects and complete source keys support direct callers without enabling generic Login',()=>{
  assert.equal(mapped({' Agent LOGIN ':'Synthetic Agent'},[{sourceHeader:' Agent LOGIN '}]).mappedRow.agent_name_raw,'Synthetic Agent');
  assert.equal(mapped({'Agent login':'Synthetic Agent'},[]).mappedRow.agent_name_raw,'Synthetic Agent');
  assert.equal(mapped({'Login':'Synthetic Agent'},[]).mappedRow.agent_name_raw,null);
});
test('zero calls and blank average stay distinct; clock and date duration forms remain supported',()=>{
  const r=mapped({'Agent login':'Synthetic Agent','Answered call':0,'AVG talking time (sec)':null,'Productive login':'32:00:00','Ringing time':new Date(Date.UTC(1899,11,30,0,0,52))}).mappedRow;
  assert.equal(r.answered_sessions,0);assert.equal(r.avg_talking_seconds,null);assert.equal(r.productive_login_seconds,115200);assert.equal(r.ringing_seconds,52);
});
test('FuseCom and FuseNet do not gain login-only identity or header acceptance',()=>{
  for(const platform of ['FUSECOM','FUSENET']){
    const p=`${platform}_AGENT_OCCUPANCY`;
    const r=mapped({'Agent login':'Synthetic Agent','Date':'2026-10-01'},headers,{...options,profileCode:p,dataGrain:'AGENT_OCCUPANCY_DAY'}).mappedRow;
    assert.equal(r.agent_name_raw,null);assert.equal(r.source_agent_key,null);
    for(const rule of getRequiredHeadersForProfile(p))assert.ok(!rule.requiredHeaders.flat().some(h=>/^agent login$/i.test(h)));
  }
});
test('legacy hash remains unchanged for same identity and login-only file identity is independent of resolved TO',()=>{
  const a=mapped({'Agent login':'Synthetic Agent'}).mappedRow;
  const b=mapped({'Agent Name':'Synthetic Agent','Agent login':'Synthetic Agent'},['Agent Name',...headers]).mappedRow;
  assert.equal(createAgentOccupancyIdentityHash(a),createAgentOccupancyIdentityHash(b));assert.equal(createAgentOccupancyContentHash(a),createAgentOccupancyContentHash(b));
  assert.equal(createAgentOccupancyIdentityHash(a),createAgentOccupancyIdentityHash({...a,task_order_id:'TO4'}));
});
async function exerciseWorkbook(wb, expectedCount){
  const validation=validateWorkbookProfile(wb,profileCode);assert.equal(validation.isValid,true,JSON.stringify(validation.errors));
  const raw=readWorksheetRows(wb,'Sheet1');assert.equal(raw.length,expectedCount);
  const prepared=[];const assignments=[];let capturedNames=[];const identities=new Map();
  const result=await processAgentOccupancyWorkbook({workbook:wb,batch:{id:1},profile:{id:2},...options,workbookValidation:validation,counters:{},chunkSize:7,dependencies:{
    createBulkAgentIdentityResolver:async(candidates,opts)=>{assert.equal(opts.matchMode,'AGENT_NAME_ONLY');assert.equal(opts.allowKronosNameFallback,true);capturedNames=candidates.map(c=>c.agentName);for(const [i,c] of candidates.entries()){assert.equal(c.personalId,null);assert.equal(c.agentLogin,null);const id=String(i+1);if(i<2){identities.set(c.agentName,{matchStatus:'MATCHED',matchMethod:'AGENT_NAME_ALIAS',employee:{employeeUid:id}});assignments.push({employeeUid:id,taskOrderId:i?'TO4':'TO10',isActive:true,effectiveFrom:'2026-01-01',actualEffectiveFrom:'2026-01-01',effectiveTo:null,rosterStatus:'ACTIVE',kronosUserStatus:0,employeeRole:'AGENT'});}else identities.set(c.agentName,{matchStatus:'UNMATCHED'});}return{resolve:c=>identities.get(c.agentName),stats:{}};},
    findScopeAssignmentsByEmployeeUids:async()=>assignments,findOccupancyEmployeeMetadataByUids:async()=>[],insertImportErrors:async()=>{},
    processChunk:async chunk=>{assert.deepEqual(chunk.headers,validation.sheets[0].headers);for(const row of chunk.rowChunk)prepared.push(prepareAgentOccupancyRow({...chunk,sourceRow:row}));}
  }});
  assert.equal(result.identityRowsScanned,expectedCount);assert.equal(prepared.length,expectedCount);
  assert.deepEqual(capturedNames,raw.map(r=>r.rowJson['Agent login']));
  assert.ok(prepared.every(r=>r.isValid),JSON.stringify(prepared.filter(r=>!r.isValid).map(r=>({row:r.excelRowNumber,conversion:r.conversionErrors,validation:r.validationErrors}))));
  assert.deepEqual(prepared.slice(0,3).map(r=>[r.mappedRow.task_order_id,r.mappedRow.mapping_status]),[['TO10','MATCHED'],['TO4','MATCHED'],[null,'UNMATCHED']]);
  assert.ok(prepared.every(r=>r.mappedRow.source_task_order===null&&r.mappedRow.production_date===options.reportDateFrom));
  return prepared;
}
test('actual two-pass processing keeps identity and scope consistent across multiple chunks',async()=>{
  const matrix=[headers,...Array.from({length:35},(_,i)=>[`Synthetic Agent ${i+1}`,...values])];await exerciseWorkbook(workbook(matrix),35);
});
// Optional local-only verification of exact source cells extracted from an XLSX.
// Do not commit private employee data or configure this variable for routine tests.
if(process.env.HERODASH_OCCUPANCY_TEST_MATRIX){
  test('uploaded workbook extracted cell matrix: all 35 rows and original metric values',async()=>{
    const matrix=JSON.parse(readFileSync(process.env.HERODASH_OCCUPANCY_TEST_MATRIX,'utf8'));assert.deepEqual(matrix[0],headers);
    const prepared=await exerciseWorkbook(workbook(matrix),35);
    const fields=['productive_login_seconds','available_idle_seconds','lunch_seconds','in_training_seconds','break_seconds','answered_sessions','avg_calls_per_hour','avg_talking_seconds','wrapup_seconds','ringing_seconds','talking_seconds','hold_seconds','inbound_seconds'];
    for(const [i,p] of prepared.entries())for(const [j,k] of fields.entries()){
      const v=matrix[i+1][j+1];const expected=v==null||v===''?null:j>=5&&j<=7?Number(v):Math.round(Number(v)*86400);
      assert.equal(p.mappedRow[k],expected,`row ${i+2} ${k}`);
    }
  });
}
