import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';

// Exercise the actual validator and row reader; only unavailable parser transports
// are isolated. Worksheet objects implement the ExcelJS methods these functions use.
const hooks = registerHooks({resolve(specifier, context, next) {
  if (specifier === 'exceljs') return {url:'data:text/javascript,export default {};',shortCircuit:true};
  if (specifier === 'csv-parse/sync') return {url:'data:text/javascript,export function parse(){throw Error("parser not used in fixture")}',shortCircuit:true};
  return next(specifier,context);
}});
const {WORKBOOK_PROFILE_DEFINITIONS: profiles,validateWorkbookProfile} = await import('../src/services/imports/usVisa/workbookValidator.js');
const {readWorksheetRows} = await import('../src/services/imports/shared/workbookReaderService.js');
hooks.deregister();

function sheet(name, rows = {}, state = 'visible') {
  const getRow = n => ({ number:n, getCell:i=>({value:rows[n]?.[i-1]??null}), eachCell(_options,cb) {
    (rows[n]||[]).forEach((value,i)=>{if(value!==null&&value!==undefined)cb({value},i+1);});
  }});
  return {name,state,rowCount:Math.max(0,...Object.keys(rows).map(Number)),getRow,findRow:n=>rows[n]?getRow(n):undefined,eachRow(_options,cb){Object.keys(rows).map(Number).sort((a,b)=>a-b).forEach(n=>cb(getRow(n),n));}};
}
function workbook(worksheets, type='XLSX') { return {worksheets,__sourceFileType:type,getWorksheet:name=>worksheets.find(s=>s.name===name)}; }
function ruleSheet(rule, values, extra={}, name=rule.sheetName||rule.sheetNameCandidates[0]) {
  return sheet(name,{[rule.headerRowNumber]:rule.requiredHeaders.map(h=>Array.isArray(h)?h[0]:h),...(values===undefined?{}:{[rule.headerRowNumber+1]:values}),...extra});
}
const code = 'HERODASH_AGENT_OCCUPANCY';
const rule = profiles[code].requiredSheets[0];
const validate = sheets => validateWorkbookProfile(workbook(sheets),code);
const first = result => result.errors[0]?.errorCode;
const empty = result => {assert.equal(result.isValid,false);assert.equal(first(result),'EMPTY_IMPORT_FILE');};

test('all 23 supported profiles reject blank and recognized header-only workbooks',()=>{
  assert.equal(Object.keys(profiles).length,23);
  for(const [profile,definition] of Object.entries(profiles)) {
    empty(validateWorkbookProfile(workbook([sheet('Blank')]),profile));
    const sheets=definition.requiredSheets.map(r=>ruleSheet(r));
    empty(validateWorkbookProfile(workbook(sheets),profile));
  }
});
test('blank workbook and whitespace, formatted gaps, cached empty formulas and rich text',()=>{
  empty(validate([]));
  empty(validate([ruleSheet(rule,['  ',null,{formula:'=""',result:''},{richText:[{text:'  '}]}],{2000:[]})]));
  empty(validate([sheet('Sheet1',{1:['  '],2:[null],90:[]})]));
});
test('zero, false and missing employee names are not empty records',()=>{
  for(const v of [0,false]){
    const data=ruleSheet(rule,[null,v]);const result=validate([data]);assert.equal(result.isValid,true,JSON.stringify(result.errors));
    assert.equal(readWorksheetRows(workbook([data]),data.name,{headerRowNumber:rule.headerRowNumber}).length,1);
  }
});
test('unknown formula without cached result is not confirmed empty',()=>{
  const result=validate([ruleSheet(rule,[{formula:'=A1',result:undefined}])]);
  assert.notEqual(first(result),'EMPTY_IMPORT_FILE');
  assert.equal(first(result),'NO_READABLE_IMPORT_ROWS');
});
test('wrong report, missing headers and unrelated data are not mislabeled empty',()=>{
  assert.equal(first(validate([sheet('Sheet1',{1:['Incorrect'],2:['record']})])),'MISSING_REQUIRED_COLUMN');
  assert.equal(first(validate([ruleSheet(rule),sheet('Unrelated',{1:['Other'],2:[9]})])),'NO_READABLE_IMPORT_ROWS');
  const values=[];values[rule.requiredHeaders.length+1]='orphan record';
  assert.equal(first(validate([ruleSheet(rule,values)])),'NO_READABLE_IMPORT_ROWS');
});
test('multi-sheet reports still allow header-only companion sheet and retain required structure',()=>{
  const profile='FUSECOM_CALL_DETAILS';const [answered,abandoned]=profiles[profile].requiredSheets;
  const result=validateWorkbookProfile(workbook([ruleSheet(answered),ruleSheet(abandoned,[1])]),profile);
  assert.equal(result.isValid,true,JSON.stringify(result.errors));
  const missing=validateWorkbookProfile(workbook([ruleSheet(abandoned,[1])]),profile);
  assert.equal(first(missing),'MISSING_REQUIRED_SHEET');
});
test('FuseNet occupancy falls back to the highest nonempty grain, not a malformed finer grain',()=>{
  const profile='FUSENET_AGENT_OCCUPANCY';const [fine,half,daily]=profiles[profile].requiredSheets;
  const result=validateWorkbookProfile(workbook([ruleSheet(fine),ruleSheet(half),ruleSheet(daily,['2026-12-16','Agent',0,0])]),profile);
  assert.equal(result.isValid,true,JSON.stringify(result.errors));assert.equal(result.sheets[0].dataGrain,daily.dataGrain);
  const bad=validateWorkbookProfile(workbook([sheet(fine.sheetName,{[fine.headerRowNumber]:['Wrong'],[fine.headerRowNumber+1]:['Record']}),ruleSheet(daily,[1])]),profile);
  assert.equal(first(bad),'MISSING_REQUIRED_COLUMN');
});
test('profile metadata-only export is empty; arbitrary text is not',()=>{
  const profile='FUSECOM_AGENT_OCCUPANCY';const r=profiles[profile].requiredSheets[0];
  empty(validateWorkbookProfile(workbook([sheet(r.sheetName,{1:[r.sheetName],2:['Start Date:','2026-12-01'],3:['End Date:','2026-12-16'],4:['Timezone','Asia/Manila']})]),profile));
  assert.notEqual(first(validateWorkbookProfile(workbook([sheet(r.sheetName,{1:['unexpected text']})]),profile)),'EMPTY_IMPORT_FILE');
});
test('CSV workbook representation uses same empty detection without changing valid records',()=>{
  empty(validateWorkbookProfile(workbook([sheet('CSV Data')],'CSV'),code));
  empty(validateWorkbookProfile(workbook([ruleSheet(rule,undefined,{},'CSV Data')],'CSV'),code));
  assert.equal(validateWorkbookProfile(workbook([ruleSheet(rule,['Agent',0],{},'CSV Data')],'CSV'),code).isValid,true);
});
test('Dynamics metadata tab does not prevent detecting a known header-only report',()=>{
  const profile='US_VISA_DOCUMENTED_CALLS';const r=profiles[profile].requiredSheets[0];
  empty(validateWorkbookProfile(workbook([ruleSheet(r),sheet('hiddenSheet',{1:['atlas_calllog:metadata'],2:['metadata']},'veryHidden')]),profile));
});
test('orchestration gates occur before batch creation and completion, empty response bypasses cache invalidation',()=>{
  const source=readFileSync(new URL('./usVisaImportService.js',import.meta.url),'utf8');
  assert.ok(source.indexOf('const workbookValidation = validateWorkbookProfile')<source.indexOf('batch = await createBatch('));
  assert.ok(source.indexOf('if (!(counters.totalRows > 0))')<source.indexOf('const finalBatch ='));
  const repository=readFileSync(new URL('../../../repositories/usVisa/imports/usVisaImportBatchRepository.js',import.meta.url),'utf8');
  assert.match(repository.slice(repository.indexOf('export async function findCompletedBatchByFileHash')),/AND b\.total_rows > 0/);
  const controller=readFileSync(new URL('../../../controllers/usVisa/usVisaImportController.js',import.meta.url),'utf8');
  assert.match(controller,/if \(result\.rejected && getFatalCode\(result\) === "EMPTY_IMPORT_FILE"\) \{[\s\S]*?res\.status\(422\)\.json\(\{ success: false, code: "EMPTY_IMPORT_FILE", message, totalRows: 0 \}\);\s*\}/);
  assert.match(controller,/finally \{\s*await removeUploadedFile\(req\.file\);/);
});
