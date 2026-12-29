import test from 'node:test';
import assert from 'node:assert/strict';
import { DOMAINS, planRow, applicableAssignments, dateKey, createEmployeeMappingResolver, previewFingerprint } from '../src/services/imports/usVisa/employeeMappingResolverService.js';
import { createAgentOccupancyIdentityHash, createAgentOccupancyContentHash, reconcileResolvedOccupancyHashes } from '../src/services/imports/usVisa/agentOccupancy/agentOccupancyHashService.js';
import { classifyPreparedChunkRows } from '../src/services/imports/usVisa/importChunkClassifier.js';
import { encodeEmployeeMappingGroupKey } from '../src/services/imports/usVisa/employeeMappingGroupKey.js';
const ledger=[{id:5,sibs_id:'0067',kronos_name:'Sample Employee',us_visa_join_date:'2026-01-01',us_visa_departure_date:'2026-10-31',status:'INACTIVE',kronos_user_status:1,organizational_role:'AGENT',task_order:'GSS 2.0 TO10 - SEASIA'}];
const fixture=d=>({id:91,raw_import_row_id:12,validation_status:'PROCESSED',ingestion_status:'ACCEPTED',production_date:'2026-10-01',period_start:'2026-10-01',period_end:'2026-10-31',transaction_date:'2026-10-01',source_modified_on:'2026-10-01 10:00:00',source_system:'HERODASH',data_grain:'AGENT_OCCUPANCY_PERIOD',report_date_from:'2026-10-01',report_date_to:'2026-10-31',task_order_id:d.preserveTask?'TO10':null,[d.id||'sibs_id']:null,[d.status||'mapping_status']:'UNMATCHED',[d.method||'mapping_method']:null});
for(const [type,domains] of Object.entries(DOMAINS))for(const domain of domains)test(`${type}: ${domain.table} maps eligible records without mutating source`,()=>{const row=fixture(domain),before=structuredClone(row);const p=planRow(domain,row,ledger,'MAP_EMPLOYEE');assert.equal(p.skip,undefined);assert.equal(p.after.sibs,'0067');assert.equal(p.after.method,'MANUAL');assert.equal(p.after.status,'MATCHED');assert.equal(p.after.task,domain.deriveTask?'TO10':null);assert.deepEqual(row,before);});
const d=DOMAINS.AGENT_ACTIVITY_PRODUCTIVE_BREAKS[1];
test('departure day inclusive, following day excluded',()=>{assert.equal(applicableAssignments(ledger,'2026-10-31','2026-10-31').length,1);assert.equal(applicableAssignments(ledger,'2026-11-01','2026-11-01').length,0);});
test('month straddling departure is not attributed in full',()=>{const d=DOMAINS.AGENT_PERFORMANCE_BY_SKILL[0];assert.match(planRow(d,{...fixture(d),period_end:'2026-11-01'},ledger,'MAP_EMPLOYEE').skip,/assignment/);});
test('invalid dates and unknown historical join are not eligibility evidence',()=>{assert.equal(dateKey('2026-02-30'),null);assert.equal(dateKey('0000-00-00'),null);assert.equal(applicableAssignments([{...ledger[0],us_visa_join_date:null}],'2026-10-01','2026-10-01').length,0);});
test('inactive ledger entry with no departure is unresolved',()=>{assert.equal(applicableAssignments([{...ledger[0],us_visa_departure_date:null}],'2026-10-01','2026-10-01').length,0);});
test('duplicate or invalid raw records never become eligible',()=>{for(const row of [{validation_status:'INVALID'},{validation_status:'DUPLICATE'},{ingestion_status:'DUPLICATE'}])assert.match(planRow(d,{...fixture(d),...row},ledger,'MAP_EMPLOYEE').skip,/duplicate/);});
test('existing matched row cannot be reassigned',()=>{assert.match(planRow(d,{...fixture(d),sibs_id:'55',mapping_status:'MATCHED'},ledger,'MAP_EMPLOYEE').skip,/no longer/);});
test('ambiguous identity can be corrected',()=>{assert.equal(planRow(d,{...fixture(d),mapping_status:'AMBIGUOUS'},ledger,'MAP_EMPLOYEE').after.status,'MATCHED');});
test('external resolution does not assign a SIBS ID',()=>{const p=planRow(d,{...fixture(d),mapping_status:'AMBIGUOUS'},[],'CONFIRM_NON_SIBS');assert.equal(p.after.sibs,null);assert.equal(p.after.status,'UNMATCHED');});
test('multiple Task Orders are never picked arbitrarily',()=>{const d=DOMAINS.AGENT_OCCUPANCY[0];assert.match(planRow(d,fixture(d),[...ledger,{...ledger[0],id:6,task_order:'TO9'}],'MAP_EMPLOYEE').skip,/conflicting/);});
test('QA existing Task Order is preserved, incompatible employee is skipped',()=>{const d=DOMAINS.QUALITY_AUDIT[0];assert.match(planRow(d,{...fixture(d),task_order_id:'TO9'},ledger,'MAP_EMPLOYEE').skip,/conflicts/);});

const key=encodeEmployeeMappingGroupKey({normalizedName:'SAMPLE NAME',normalizedColumn:'AGENT NAME'});
const input={resolutionType:'MAP_EMPLOYEE',employeeLedgerId:'5',reason:'Verified source name',saveSourceAlias:false};
const t=new Proxy({}, {get:(_,k)=>k});
// Transaction-aware mock of the exact resolver SQL interface. Never claims a live MySQL execution.
function harness({failAudit=false,reportType='AGENT_ACTIVITY_PRODUCTIVE_BREAKS',target=d,raw=fixture(d),extraIssues=[],engine='InnoDB',aliasCollision=false,ledgerRows=ledger,sourceName='Sample Name'}={}){
 let row=structuredClone(raw),audit=[],snapshot,log=[];let counter={commit:0,rollback:0,release:0};
 const conn={beginTransaction:async()=>{snapshot=structuredClone({row,audit});},commit:async()=>{counter.commit++;},rollback:async()=>{counter.rollback++;({row,audit}=snapshot);},release:()=>counter.release++,query:async(sql,args=[])=>{
  log.push({sql,args});assert.equal((sql.match(/\?/g)||[]).length,args.length,sql);
  if(sql.includes('information_schema.TABLES'))return [args.slice(1).map(TABLE_NAME=>({TABLE_NAME,ENGINE:engine}))];
  if(sql.includes('GET_LOCK'))return [[{acquired:1}]];if(sql.includes('RELEASE_LOCK'))return [[{released:1}]];
  if(sql.includes('JOIN usVisaImportProfiles'))return [[{id:1,status:'COMPLETED',import_profile_id:23,source_system:'HERODASH',report_type:reportType}]];
  if(sql.includes('FROM usVisaEmployeeLedger WHERE id='))return [[ledgerRows[0]]];
  if(sql.includes('FROM usVisaEmployeeLedger WHERE CAST'))return [ledgerRows];
  if(sql.includes('FROM usVisaEmployeeLedger WHERE id<>'))return [aliasCollision?[{id:6}]:[]];
  if(sql.startsWith('UPDATE usVisaEmployeeLedger'))return [{affectedRows:1}];
  if(sql.includes('SELECT DISTINCT e.raw_row_id'))return [[{raw_row_id:12,raw_value:sourceName,column_name:'Agent name'},...extraIssues]];
  if(sql.startsWith('SELECT raw_import_row_id FROM'))return [audit.filter(a=>!a.reversed_at).map(a=>({raw_import_row_id:a.raw_import_row_id}))];
  if(sql.startsWith('SELECT m.id,m.raw_import_row_id'))return [sql.includes(`FROM ${target.table} m`)?[row]:[]];
  if(sql.startsWith('SELECT m.id,r.id AS raw_import_row_id'))return [[row]];
  if(sql.startsWith('UPDATE '+target.table)){
    const c=target.id||'sibs_id',s=target.status||'mapping_status',m=target.method||'mapping_method';
    row={...row,[c]:args[0],[s]:args[1],[m]:args[2],...(target.deriveTask?{task_order_id:args[3]}:{})};return [{affectedRows:1}];}
  if(sql.startsWith('INSERT INTO usVisaEmployeeMappingResolutions')){if(failAudit)throw new Error('simulated audit failure');const fields=sql.match(/\(([^)]+)\) VALUES/)[1].split(',');audit.push(Object.fromEntries(fields.map((f,i)=>[f,args[i]])));return [{affectedRows:1}];}
  if(sql.startsWith('SELECT * FROM usVisaEmployeeMappingResolutions'))return [audit.filter(a=>a.resolution_group_id===args[1]&&!a.reversed_at)];
  if(sql.startsWith('UPDATE usVisaEmployeeMappingResolutions')){audit.forEach(a=>a.reversed_at='now');return [{affectedRows:audit.length}];}
  if(sql.startsWith('SELECT id FROM '+target.table))return [[{id:row.id}]];
  throw new Error('Unexpected mock SQL: '+sql);
 }};
 return {api:createEmployeeMappingResolver({db:{getConnection:async()=>conn},tables:t,emailVersionsTable:'versions',schemaName:'pms_db'}),state:()=>({row,audit,counter,log})};
}
test('preview then resolve and undo changes only canonical mapping fields, with exact audit',async()=>{const h=harness();const p=await h.api.preview(1,key,input);assert.equal(p.eligibleRows,1);assert.equal(h.state().row.sibs_id,null);const r=await h.api.resolve(1,key,{...input,previewToken:p.previewToken},'WFM-1');assert.equal(r.affectedRows,1);assert.equal(h.state().row.sibs_id,'0067');assert.equal(h.state().audit[0].previous_sibs_id,null);assert.equal(h.state().audit[0].resolved_by_sibs_id,'WFM-1');await h.api.undo(1,r.resolutionGroupId,'WFM-2');assert.equal(h.state().row.sibs_id,null);assert.equal(h.state().row.mapping_status,'UNMATCHED');assert.equal(h.state().audit[0].reversed_at,'now');assert.equal(h.state().counter.commit,3);assert.ok(h.state().log.filter(x=>/^(UPDATE|INSERT)/.test(x.sql)).every(x=>!x.sql.includes('usVisaRawImportRows')));});
test('audit failure rolls back the canonical update',async()=>{const h=harness({failAudit:true});const p=await h.api.preview(1,key,input);await assert.rejects(h.api.resolve(1,key,{...input,previewToken:p.previewToken},'WFM-1'),/audit failure/);assert.equal(h.state().row.sibs_id,null);assert.equal(h.state().audit.length,0);assert.equal(h.state().counter.rollback,1);});
test('invalid or stale preview token cannot write',async()=>{const h=harness();await assert.rejects(h.api.resolve(1,key,{...input,previewToken:'bad'},'WFM-1'),/stale/);assert.equal(h.state().row.sibs_id,null);assert.equal(h.state().audit.length,0);});
test('repeat confirmation cannot write an already resolved row',async()=>{const h=harness();const p=await h.api.preview(1,key,input);await h.api.resolve(1,key,{...input,previewToken:p.previewToken},'WFM-1');await assert.rejects(h.api.resolve(1,key,{...input,previewToken:p.previewToken},'WFM-1'),/stale/);assert.equal(h.state().audit.length,1);});
test('missing actor prevents any transaction',async()=>{const h=harness();assert.throws(()=>h.api.resolve(1,key,input,''),/Authenticated/);assert.equal(h.state().log.length,0);});
test('historical email correction writes explicit audit fields only',async()=>{const target=DOMAINS.EMAIL_RAW_DATA[0],raw={...fixture(target),email_version_id:100,email_checksum:'source-checksum',email_is_current:0};const h=harness({reportType:'EMAIL_RAW_DATA',target,raw});const p=await h.api.preview(1,key,input);assert.equal(p.eligibleRows,1);await h.api.resolve(1,key,{...input,previewToken:p.previewToken},'WFM-1');assert.equal(h.state().row.modified_by_sibs_id,null);assert.equal(h.state().audit[0].email_version_id,100);assert.equal(h.state().audit[0].resolved_sibs_id,'0067');assert.ok(!h.state().log.some(x=>x.sql.startsWith('UPDATE usVisaRawEmailCases')));});
test('latest email correction updates canonical and exact version reference',async()=>{const target=DOMAINS.EMAIL_RAW_DATA[0],raw={...fixture(target),email_version_id:100,email_checksum:'source-checksum',email_is_current:1,current_sibs:null,current_status:'UNMATCHED',current_method:null};const h=harness({reportType:'EMAIL_RAW_DATA',target,raw});const p=await h.api.preview(1,key,input);await h.api.resolve(1,key,{...input,previewToken:p.previewToken},'WFM-1');assert.equal(h.state().row.modified_by_sibs_id,'0067');assert.equal(h.state().audit[0].email_version_id,100);});
test('new email case without an INSERT version is still eligible for manual mapping',async()=>{const target=DOMAINS.EMAIL_RAW_DATA[0],raw={...fixture(target),email_version_id:null,email_checksum:'source-checksum',email_is_current:1,current_sibs:null,current_status:'UNMATCHED',current_method:null};const h=harness({reportType:'EMAIL_RAW_DATA',target,raw});const p=await h.api.preview(1,key,input);assert.equal(p.eligibleRows,1);await h.api.resolve(1,key,{...input,previewToken:p.previewToken},'WFM-1');assert.equal(h.state().audit[0].email_version_id,null);assert.equal(h.state().row.modified_by_sibs_id,'0067');});
test('missing canonical rows remain unresolved',async()=>{const h=harness({extraIssues:[{raw_row_id:99,raw_value:'Sample Name',column_name:'Agent name'}]});const p=await h.api.preview(1,key,input);assert.equal(p.eligibleRows,1);assert.equal(p.skippedRows,1);assert.match(p.skipped[0].message,/No eligible canonical/);});

test('nontransactional target refuses to write',async()=>{const h=harness({engine:'MyISAM'});const p=await h.api.preview(1,key,input);await assert.rejects(h.api.resolve(1,key,{...input,previewToken:p.previewToken},'WFM-1'),/InnoDB/);assert.equal(h.state().audit.length,0);assert.equal(h.state().row.sibs_id,null);});
test('source alias collision prevents preview',async()=>{const h=harness({aliasCollision:true});await assert.rejects(h.api.preview(1,key,{...input,saveSourceAlias:true}),/already assigned/);assert.equal(h.state().audit.length,0);});
test('saving a source-specific alias is optional and happens in the correction transaction',async()=>{const h=harness();const req={...input,saveSourceAlias:true};const p=await h.api.preview(1,key,req);assert.equal(p.alias.field,'herodash_name');const r=await h.api.resolve(1,key,{...req,previewToken:p.previewToken},'WFM-1');assert.equal(r.aliasSaved,true);assert.ok(h.state().log.some(x=>x.sql.startsWith('UPDATE usVisaEmployeeLedger SET herodash_name=')));});
test('occupancy reupload after a manual TO correction remains duplicate or conflict, never a new canonical row',()=>{const original={source_system:'FUSECOM',data_grain:'AGENT_OCCUPANCY_15_MINUTE',production_date:'2026-10-01',interval_start_utc:'2026-10-01 00:00:00',source_agent_key:'Sample Name',task_order_id:null,logged_seconds:900};const oldHash=createAgentOccupancyIdentityHash(original);const prior={id:1,contentHash:createAgentOccupancyContentHash(original),manualResolution:true,previousTaskOrder:null};const prepare=logged_seconds=>{const mappedRow={...original,task_order_id:'TO10',logged_seconds};return {mappedRow,rowHash:createAgentOccupancyIdentityHash(mappedRow),contentHash:createAgentOccupancyContentHash(mappedRow),isValid:true};};for(const [seconds,expected] of [[900,'DUPLICATE_ROW'],[901,'ROW_CONFLICT']]){const incoming=prepare(seconds);assert.notEqual(incoming.rowHash,oldHash);const existingByHash=reconcileResolvedOccupancyHashes(new Map([[oldHash,prior]]),[incoming]);assert.equal(classifyPreparedChunkRows({rows:[incoming],existingByHash})[0].classification,expected);}assert.equal(classifyPreparedChunkRows({rows:[prepare(900)],existingByHash:reconcileResolvedOccupancyHashes(new Map([[oldHash,{...prior,manualResolution:false}]]),[prepare(900)])})[0].classification,'NEW');});


test('existing source alias returns a formal advisory and can be bypassed without changing it',async()=>{
  const h=harness({ledgerRows:[{...ledger[0],herodash_name:'Existing Name'}]});
  await assert.rejects(h.api.preview(1,key,{...input,saveSourceAlias:true}),e=>e.code==='ALIAS_EXISTS'&&e.status===409&&/already has a registered alias/.test(e.message)&&/Deselect/.test(e.message));
  const p=await h.api.preview(1,key,input);
  await h.api.resolve(1,key,{...input,previewToken:p.previewToken},'WFM-1');
  assert.equal(h.state().row.sibs_id,'0067');
  assert.ok(!h.state().log.some(x=>x.sql.startsWith('UPDATE usVisaEmployeeLedger')));
});
test('alias collision has a separate advisory code',async()=>{
  const h=harness({aliasCollision:true});
  await assert.rejects(h.api.preview(1,key,{...input,saveSourceAlias:true}),e=>e.code==='ALIAS_COLLISION'&&/another Employee Ledger record/.test(e.message));
});
test('multiple dated ledger records are not mislabeled as an existing alias',async()=>{
  const h=harness({ledgerRows:[ledger[0],{...ledger[0],id:6}]});
  await assert.rejects(h.api.preview(1,key,{...input,saveSourceAlias:true}),e=>e.code==='ALIAS_LEDGER_REVIEW'&&/multiple or unverified/.test(e.message));
});
test('oversized source name has its own unavailable advisory',async()=>{
  const name='A'.repeat(192),largeKey=encodeEmployeeMappingGroupKey({normalizedName:name,normalizedColumn:'AGENT NAME'});
  // Use the same harness with an injected source issue instead of changing production validation.
  const h=harness({sourceName:name});
  await assert.rejects(h.api.preview(1,largeKey,{...input,saveSourceAlias:true}),e=>e.code==='ALIAS_UNAVAILABLE'&&/length/.test(e.message));
});
function listingHarness(){
  const log=[];const data=[{resolutionId:'r1',sibsId:'0067',mappedEmployeeName:'Sample Employee',affectedRows:66}];
  const db={query:async(sql,args)=>{log.push({sql,args});assert.equal((sql.match(/\?/g)||[]).length,args.length);if(sql.includes(' AS total FROM '))return [[{total:'2'}]];if(sql.includes(' AS mappedGroups'))return [[{mappedGroups:'3',resolvedRows:'231',nonSibsGroups:'1'}]];if(sql.includes(' AS mappedEmployeeName'))return [data];throw new Error('Unexpected SQL');}};
  return {api:createEmployeeMappingResolver({db,tables:t,emailVersionsTable:'versions',schemaName:'pms_db'}),log,data};
}
test('resolution summaries are batch-wide, active-only, and independent of search and pagination',async()=>{
  const h=listingHarness();const r=await h.api.list(7,{limit:1,offset:1,search:'Sample Employee'});
  assert.deepEqual(r.summary,{mappedGroups:3,resolvedRows:231,nonSibsGroups:1});assert.equal(r.total,2);assert.deepEqual(r.data,h.data);
  assert.deepEqual(h.log[1].args,['7']);assert.match(h.log[1].sql,/reversed_at IS NULL/);assert.match(h.log[1].sql,/COUNT\(DISTINCT CASE/);
  assert.deepEqual(h.log[2].args,['7',...Array(5).fill('%Sample Employee%'),1,1]);
});
test('resolved list searches source and ledger names at group scope without reducing affected row counts',async()=>{
  const h=listingHarness();await h.api.list(7,{search:'Sample'});
  for(const {sql} of [h.log[0],h.log[2]]){assert.match(sql,/hit.resolution_group_id=a.resolution_group_id/);assert.match(sql,/l.kronos_name LIKE/);assert.match(sql,/l.agent_name LIKE/);}
  assert.match(h.log[2].sql,/COUNT\(\*\) AS affectedRows/);assert.match(h.log[2].sql,/ORDER BY l.id DESC LIMIT 1/);assert.doesNotMatch(h.log[2].sql,/JOIN usVisaEmployeeLedger/);
  assert.match(h.log[2].sql,/CAST\(TRIM\(l.sibs_id\) AS BINARY\)/);
});
test('unfiltered resolution list retains pagination including reversed history',async()=>{
  const h=listingHarness();await h.api.list(7);assert.deepEqual(h.log[0].args,['7']);assert.deepEqual(h.log[2].args,['7',25,0]);assert.match(h.log[2].sql,/MAX\(a.reversed_at\) AS reversedAt/);assert.doesNotMatch(h.log[0].sql,/reversed_at IS NULL/);
});
