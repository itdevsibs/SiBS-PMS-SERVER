import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {readFileSync} from 'node:fs';
// Isolate external workbook/DB transports; run real validator, mapper and query builders.
const statements=[];
const key=Symbol.for('importDetailsDb');globalThis[key]={query:async(sql,args)=>{statements.push({sql,args});return [[]];}};
const processorExports={agentInteractionImportProcessor:'processAgentInteractionWorkbook',agentActivityImportProcessor:'processAgentActivityWorkbook',agentPerformanceBySkillImportProcessor:'processAgentPerformanceBySkillWorkbook',callImportProcessor:'processCallReportWorkbook',chatImportProcessor:'processChatReportWorkbook',agentOccupancyImportProcessor:'processAgentOccupancyWorkbook',emailRawDataImportProcessor:'processEmailRawDataWorkbook',qualityAuditImportProcessor:'processQualityAuditWorkbook',skillStatisticsImportProcessor:'processSkillStatisticsWorkbook',documentedCallImportProcessor:'processDocumentedCallWorkbook'};
const hooks=registerHooks({load(url,ctx,next){
 if(url.endsWith('/src/config/db.js'))return {format:'module',shortCircuit:true,source:`export const pmsDb=globalThis[Symbol.for('importDetailsDb')];export const kronosDb=pmsDb,hrisDb=pmsDb;export const pmsTables=new Proxy({},{get:(_,k)=>k}),kronosTables=pmsTables,hrisTables=pmsTables;export const dbTable=(...a)=>a.join('.'),PMS_DB_NAME='pms_db';`};
 if(url.endsWith('/workbookReaderService.js'))return {format:'module',shortCircuit:true,source:`export const getCellSourceValue=c=>c?.value;export const getWorksheetNames=w=>Object.keys(w.sheets);export const readHeaderRow=(w,s,r)=>(w.sheets[s]?.[r]||[]).map((sourceHeader,i)=>({sourceHeader,columnNumber:i+1}));`};
 if(url.endsWith('/versionedCountryRows.js'))return {format:'module',shortCircuit:true,source:`export const readVersionedCountryRows=async()=>({rows:[],version:null,profiles:[]});`};
 const f=url.split('/').pop().replace(/\.js$/,'');
 if(Object.hasOwn(processorExports,f))return {format:'module',shortCircuit:true,source:`export async function ${processorExports[f]}(){}`};
 return next(url,ctx);
}});
const {WORKBOOK_PROFILE_DEFINITIONS,validateWorkbookProfile}=await import('../src/services/imports/usVisa/workbookValidator.js');
const {getUsVisaImportProcessor}=await import('../src/services/imports/usVisa/importProfileDispatcher.js');
const {getCallSourceSystem}=await import('../src/services/imports/usVisa/calls/callMapper.js');
const {parseCalendarRequest,calendarWhere}=await import('../src/repositories/usVisa/imports/usVisaImportCalendarRepository.js');
const {buildBaseFilters,getDistinctSkillsByCountry}=await import('../src/repositories/usVisa/calls/callKpiRepository.js');
const {getChatKpiDateBounds,getDistinctChatSkillsByCountry}=await import('../src/repositories/usVisa/chats/usVisaChatKpiRepository.js');
hooks.deregister();
for(const type of ['CALL','CHAT']){
  for(const source of ['FUSECOM','FUSENET','HERODASH'])test(`${source} ${type} validator and dispatcher resolve canonical profile`,()=>{
    const code=`${source}_${type}_DETAILS`,def=WORKBOOK_PROFILE_DEFINITIONS[code];assert.ok(def);assert.equal(def.sourceSystem,source);
    const sheets=Object.fromEntries(def.requiredSheets.map(rule=>[rule.sheetName||rule.sheetNameCandidates[0],{[rule.headerRowNumber]:rule.requiredHeaders.map(h=>Array.isArray(h)?h[0]:h)}]));
    // Use nonempty worksheets: the validator now intentionally rejects header-only exports.
    for (const rule of def.requiredSheets) sheets[rule.sheetName||rule.sheetNameCandidates[0]][rule.headerRowNumber+1]=['fixture-record'];
    const worksheets=Object.entries(sheets).map(([name,rows])=>({name,rowCount:Math.max(...Object.keys(rows).map(Number)),getRow(n){return {eachCell(_opts,cb){(rows[n]||[]).forEach((value,i)=>cb({value},i+1));}};}}));
    const result=validateWorkbookProfile({sheets,worksheets,getWorksheet:name=>worksheets.find(s=>s.name===name)},code);assert.equal(result.isValid,true,JSON.stringify(result.errors));
    const p=getUsVisaImportProcessor({reportType:`${type}_DETAILS`});assert.equal(p.domain,`${type}_DETAILS`);assert.equal(typeof p.processWorkbook,'function');
    assert.equal(WORKBOOK_PROFILE_DEFINITIONS[`${source}_${type}_REPORT_EOD`],undefined);
    if(type==='CALL')assert.equal(getCallSourceSystem(code),source);
  });
  test(`${type} canonical and old calendar filters generate equivalent historical predicates`,()=>{
    const q={month:'2026-12',tool:'Fusecom'};const a=parseCalendarRequest({...q,level:`${type} DETAILS`});
    const b=parseCalendarRequest({...q,level:`${type} REPORT (EOD)`});assert.deepEqual(a,b);
    const {params}=calendarWhere(a);assert.ok(params.includes(`%${type}_DETAILS%`));assert.ok(params.includes(`%${type}_REPORT%`));assert.ok(params.includes(`%${type}_EOD%`));assert.equal(params.includes('%AGENT_LEVEL%'),type==='CALL');
  });
}
test('actual Call and Chat queries use new report types and completed batches',async()=>{
 assert.equal(buildBaseFilters().values[2],'CALL_DETAILS');assert.equal(buildBaseFilters({reportType:'SKILL_STATISTICS'}).values[2],'SKILL_STATISTICS');
 await getChatKpiDateBounds();await getDistinctChatSkillsByCountry();await getDistinctSkillsByCountry();
 assert.ok(statements.some(s=>s.sql.includes("p.report_type = 'CALL_DETAILS'")));assert.ok(statements.some(s=>s.sql.includes("p.report_type = 'CHAT_DETAILS'")));assert.ok(statements.every(s=>!s.sql.includes('REPORT_EOD')));
});
test('batch file identity and insertion still reference numeric profile ID',()=>{
 const src=readFileSync(new URL('../../../repositories/usVisa/imports/usVisaImportBatchRepository.js',import.meta.url),'utf8');assert.match(src,/INSERT INTO[\s\S]*?import_profile_id,/);assert.match(src,/findCompletedBatchByFileHash\(fileHash, importProfileId/);assert.match(src,/p\.id = b\.import_profile_id/);
});
