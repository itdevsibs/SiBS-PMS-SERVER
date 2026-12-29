// Shared manual resolution workflow. All SQL identifiers come from this allowlist.
// Raw import rows, workbook values and content/identity hashes are never changed.
import { createHash, randomUUID } from 'node:crypto';
import { decodeEmployeeMappingGroupKey, normalizeMappingSourceIdentity } from './employeeMappingGroupKey.js';
import { applyOccupancyIdentityAndScope, buildOccupancyScopeIndex } from './agentOccupancy/agentOccupancyScopeService.js';

export const DOMAINS = Object.freeze({
  CALL_DETAILS: [{table:'usVisaRawCalls',date:'production_date'}],
  CHAT_DETAILS: [{table:'usVisaRawChats',date:'production_date'}],
  DOCUMENTED_CALLS: [{table:'usVisaRawDocumentedCalls',date:'production_date'}],
  AGENT_LEVEL: [{table:'usVisaRawAgentInteractions',date:'production_date',preserveTask:true}],
  AGENT_OCCUPANCY: [{table:'usVisaRawAgentOccupancy',date:'production_date',deriveTask:true}],
  AGENT_ACTIVITY_PRODUCTIVE_BREAKS: [
    {table:'usVisaRawAgentActivity',date:'production_date',deriveTask:true,accepted:true},
    {table:'usVisaRawAgentLoginSessions',date:'production_date',accepted:true},
    {table:'usVisaRawAgentSystemAutoPauses',date:'production_date',accepted:true}],
  AGENT_PERFORMANCE_BY_SKILL: [{table:'usVisaRawAgentPerformanceBySkill',date:'period_start',end:'period_end',accepted:true}],
  QUALITY_AUDIT: [{table:'usVisaQualityAudits',date:'transaction_date',status:'employee_mapping_status',method:'employee_mapping_method',preserveTask:true}],
  EMAIL_RAW_DATA: [{table:'usVisaRawEmailCases',date:'source_modified_on',id:'modified_by_sibs_id',status:'modified_by_mapping_status',method:'modified_by_mapping_method',email:true}],
});
const LOCK='sibs:pms:us-visa:raw-import';
const MAX_ROWS=20000;
const eligibleRaw=new Set(['PROCESSED','VALID','WARNING']);
const unresolved=new Set(['UNMATCHED','AMBIGUOUS']);
const qmarks=n=>Array(n).fill('?').join(',');
const str=v=>v==null?null:String(v);
const norm=v=>String(v??'').trim().toUpperCase();
const uid=v=>String(v??'').trim().replace(/^SIB-\s*/i,'');
const same=(a,b)=>str(a)===str(b);
const fail=(message,status=409,code)=>Object.assign(new Error(message),{status,code});
const aliasAdvice='Deselect the option to save the source name to continue resolving this batch without changing the Employee Ledger.';
const id=v=>{const s=String(v??''); if(!/^[1-9]\d{0,19}$/.test(s)) throw fail('Invalid record identifier.',400);return s;};
export function dateKey(v){const s=String(v??'').slice(0,10);return /^\d{4}-\d{2}-\d{2}$/.test(s)&&s!=='0000-00-00'&&Number.isFinite(Date.parse(s+'T00:00:00Z'))&&new Date(s+'T00:00:00Z').toISOString().slice(0,10)===s?s:null;}
function emptyDate(v){return v==null||String(v).trim()===''||String(v).slice(0,10)==='0000-00-00';}
function toCode(v){return String(v??'').toUpperCase().match(/\bTO\s*(\d+)\b/)?.[1] ? `TO${Number(String(v).toUpperCase().match(/\bTO\s*(\d+)\b/)[1])}` : null;}
export function applicableAssignments(rows,from,to){
  if(!from||!to||from>to)return [];
  return rows.filter(l=>{const start=dateKey(l.us_visa_join_date),end=dateKey(l.us_visa_departure_date);const inactive=norm(l.status)==='INACTIVE'||(l.kronos_user_status!=null&&String(l.kronos_user_status)!=='0');return start&&start<=from&&(emptyDate(l.us_visa_departure_date)||end)&&(!end||end>=to)&&(!inactive||end);});
}
function cols(d){return {id:d.id||'sibs_id',status:d.status||'mapping_status',method:d.method||'mapping_method'};}
export function planRow(d,row,ledger,action){
  const c=cols(d),before={sibs:str(row[c.id]),status:str(row[c.status]),method:str(row[c.method]),task:d.deriveTask?str(row.task_order_id):null};
  if(!unresolved.has(norm(before.status))||before.sibs) return {skip:'Identity is no longer unresolved.'};
  if(!eligibleRaw.has(norm(row.validation_status))||(d.accepted&&norm(row.ingestion_status)!=='ACCEPTED')) return {skip:'Rejected or duplicate source record.'};
  if(action==='CONFIRM_NON_SIBS') return {before,after:{...before,sibs:null,status:'UNMATCHED',method:before.method}};
  let from=dateKey(row[d.date]),to=dateKey(row[d.end||d.date]);
  if(d.table==='usVisaRawAgentOccupancy'&&row.data_grain==='AGENT_OCCUPANCY_PERIOD'){from=dateKey(row.report_date_from);to=dateKey(row.report_date_to);}
  const assignments=applicableAssignments(ledger,from,to);
  if(!assignments.length)return {skip:'No verified ledger assignment covering the record date or period.'};
  let task=before.task;
  if(d.deriveTask){
    const orders=[...new Set(assignments.map(l=>toCode(l.task_order)).filter(Boolean))];
    if(orders.length!==1)return {skip:'Task Order assignment is missing or conflicting.'};
    task=orders[0];
    if(d.table==='usVisaRawAgentOccupancy'){
      const sourceOrder=toCode(row.source_task_order||row.task_order_id);
      if(sourceOrder&&sourceOrder!==task)return {skip:'Source Task Order conflicts with ledger assignment.'};
      const scope=buildOccupancyScopeIndex(assignments.map(l=>({employeeUid:uid(l.sibs_id),taskOrderId:toCode(l.task_order),effectiveFrom:dateKey(l.us_visa_join_date),actualEffectiveFrom:dateKey(l.us_visa_join_date),effectiveTo:dateKey(l.us_visa_departure_date),isActive:true,rosterStatus:l.status,kronosUserStatus:l.kronos_user_status,employeeRole:l.organizational_role})));
      const mapped=applyOccupancyIdentityAndScope(row,{matchStatus:'MATCHED',matchMethod:'MANUAL',employee:{employeeUid:uid(ledger[0].sibs_id)}},scope);
      if(mapped.mapping_status!=='MATCHED'||mapped.task_order_id!==task)return {skip:'Occupancy scope requires review.'};
    }
  }
  if(d.preserveTask&&row.task_order_id&&(!toCode(row.task_order_id)||!assignments.some(l=>toCode(l.task_order)===toCode(row.task_order_id))))return {skip:'Existing Task Order conflicts with ledger assignment.'};
  return {before,after:{sibs:uid(ledger[0].sibs_id),status:'MATCHED',method:'MANUAL',task}};
}
export function previewFingerprint(plan){return createHash('sha256').update(JSON.stringify({batch:plan.batch.id,group:plan.groupKey,action:plan.action,employee:plan.employee?.id??null,alias:plan.alias,reason:plan.reason,rows:plan.rows.map(x=>[x.domain.table,x.row.id,x.row.raw_import_row_id,x.row.email_version_id??null,x.row.email_checksum??null,x.row.source_modified_on??null,x.row.email_is_current??null,x.before,x.after]),skipped:plan.skipped})).digest('hex');}
export function createEmployeeMappingResolver({db,tables:t,emailVersionsTable:versions,schemaName}){
  const audit=t.usVisaEmployeeMappingResolutions;
  const query=async(conn,sql,args=[]) => (await conn.query(sql,args))[0];
  const batch=async(conn,batchId)=>{const [b]=await query(conn,`SELECT b.id,b.status,b.import_profile_id,p.report_type,p.source_system FROM ${t.usVisaImportBatches} b JOIN ${t.usVisaImportProfiles} p ON p.id=b.import_profile_id WHERE b.id=? FOR UPDATE`,[id(batchId)]);if(!b)throw fail('Import batch not found.',404);if(!['COMPLETED','COMPLETED_WITH_ERRORS'].includes(b.status))throw fail('Only completed batches can be resolved.');return b;};
  const withLock=async fn=>{const conn=await db.getConnection();let locked=false,begun=false;try{const [l]=await query(conn,'SELECT GET_LOCK(?, 10) AS acquired',[LOCK]);if(Number(l?.acquired)!==1)throw fail('An import or correction is in progress. Retry shortly.');locked=true;await conn.beginTransaction();begun=true;const value=await fn(conn);await conn.commit();begun=false;return value;}catch(e){if(begun)await conn.rollback();throw e;}finally{try{if(locked)await conn.query('SELECT RELEASE_LOCK(?)',[LOCK]);}finally{conn.release();}}};
  // A rollback is meaningful only on transactional tables. Fail before writes
  // if the deployment schema is incomplete or any target is nontransactional.
  async function ensureTransactional(conn,domainTables,alias=false){
    const names=[...new Set([audit,...domainTables,...(alias?[t.usVisaEmployeeLedger]:[])].map(v=>String(v).split('.').at(-1).replace(/`/g,'')))];
    if(!schemaName||names.some(v=>!/^\w+$/.test(v)))throw fail('Resolver database configuration is invalid.');
    const engines=await query(conn,`SELECT TABLE_NAME,ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME IN (${qmarks(names.length)})`,[schemaName,...names]);
    if(names.some(n=>!engines.some(e=>e.TABLE_NAME===n&&norm(e.ENGINE)==='INNODB')))throw fail('Resolver requires the audit table and affected canonical tables to use InnoDB. Run the database preflight.');
  }
  const nameExpr="UPPER(TRIM(REGEXP_REPLACE(COALESCE(e.raw_value,''), '[[:space:]]+', ' ')))";
  const colExpr="UPPER(TRIM(REGEXP_REPLACE(COALESCE(e.column_name,''), '[[:space:]]+', ' ')))";
  async function loadPlan(conn,batchId,groupKey,input){
    const b=await batch(conn,batchId),identity=decodeEmployeeMappingGroupKey(groupKey),domains=DOMAINS[b.report_type];
    if(!domains)throw fail('This import does not support employee mapping.',400);
    if(!identity)throw fail('Invalid employee mapping group.',400);
    const action=input.resolutionType,reason=String(input.reason??'').trim();
    if(!['MAP_EMPLOYEE','CONFIRM_NON_SIBS'].includes(action)||reason.length<3||reason.length>500)throw fail('Select a resolution and enter a reason (3–500 characters).',400);
    const [selected]=action==='MAP_EMPLOYEE'?await query(conn,`SELECT id,sibs_id,kronos_name,agent_name FROM ${t.usVisaEmployeeLedger} WHERE id=? FOR UPDATE`,[id(input.employeeLedgerId)]):[];
    if(action==='MAP_EMPLOYEE'&&!uid(selected?.sibs_id))throw fail('Select a valid Employee Ledger record.',400);
    const ledger=selected?await query(conn,`SELECT id,sibs_id,kronos_name,agent_name,us_visa_join_date,us_visa_departure_date,status,kronos_user_status,organizational_role,task_order,fusecom_name,fusenet_name,herodash_name,msd_name FROM ${t.usVisaEmployeeLedger} WHERE CAST(TRIM(sibs_id) AS BINARY)=CAST(? AS BINARY) FOR UPDATE`,[selected.sibs_id]):[];
    if(selected&&!ledger.length)throw fail('Employee Ledger record is unavailable.');
    const groupFilter=identity.missingIssueId?'e.id=?':`CAST(${nameExpr} AS BINARY)=CAST(? AS BINARY) AND CAST(${colExpr} AS BINARY)=CAST(? AS BINARY)`;
    const issues=await query(conn,`SELECT DISTINCT e.raw_row_id,e.raw_value,e.column_name FROM ${t.usVisaImportErrors} e WHERE e.batch_id=? AND e.error_type='EMPLOYEE_MAPPING' AND e.error_code<>'EMPLOYEE_OUT_OF_SCOPE' AND ${groupFilter} ORDER BY e.raw_row_id LIMIT ${MAX_ROWS+1}`,[b.id,...(identity.missingIssueId?[identity.missingIssueId]:[identity.normalizedName,identity.normalizedColumn])]);
    if(!issues.length)throw fail('Employee mapping group not found.',404);
    if(issues.length>MAX_ROWS)throw fail('This group exceeds the safe transaction limit; contact an administrator.');
    const issueByRow=new Map(issues.filter(x=>x.raw_row_id).map(x=>[str(x.raw_row_id),x]));
    const ids=[...issueByRow.keys()],found=new Map(),active=new Set();
    const existing=await query(conn,`SELECT raw_import_row_id FROM ${audit} WHERE batch_id=? AND reversed_at IS NULL`,[b.id]);existing.forEach(x=>active.add(str(x.raw_import_row_id)));
    for(let offset=0;offset<ids.length;offset+=500){const chunk=ids.slice(offset,offset+500);
      for(const d of domains){const c=cols(d);let rows;
        if(d.email){
          // Email INSERTs have no version record under the compact-history
          // architecture. Every accepted raw row still carries its CRM UUID
          // and immutable Modified By identity for a safe mapping preview.
          const sourceCase=`LOWER(TRIM(JSON_UNQUOTE(JSON_EXTRACT(r.row_json, '$."(Do Not Modify) Case"'))))`;
          const checksum=`JSON_UNQUOTE(JSON_EXTRACT(r.row_json, '$."(Do Not Modify) Row Checksum"'))`;
          const rawModified=`JSON_UNQUOTE(JSON_EXTRACT(r.row_json, '$."(Do Not Modify) Modified On"'))`;
          const sourceDate=`COALESCE(v.source_modified_on,
            STR_TO_DATE(REPLACE(LEFT(${rawModified},19),'T',' '),'%Y-%m-%d %H:%i:%s'),
            STR_TO_DATE(${rawModified},'%m/%d/%Y %h:%i:%s %p'),
            STR_TO_DATE(${rawModified},'%m/%d/%Y %H:%i:%s'))`;
          const mapped=field=>`COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(v.new_state_json,'$.attribution.${field}')),'null'),
            NULLIF(JSON_UNQUOTE(JSON_EXTRACT(v.new_state_json,'$.${field}')),'null'),m.${field})`;
          rows=await query(conn,`SELECT m.id,r.id AS raw_import_row_id,r.validation_status,
            v.id AS email_version_id,COALESCE(v.source_row_checksum,${checksum}) AS email_checksum,
            ${sourceDate} AS source_modified_on,
            ${mapped('modified_by_sibs_id')} AS modified_by_sibs_id,
            ${mapped('modified_by_mapping_status')} AS modified_by_mapping_status,
            ${mapped('modified_by_mapping_method')} AS modified_by_mapping_method,
            (m.source_row_checksum=COALESCE(v.source_row_checksum,${checksum})) AS email_is_current,
            m.modified_by_sibs_id AS current_sibs,m.modified_by_mapping_status AS current_status,
            m.modified_by_mapping_method AS current_method
            FROM ${t.usVisaRawImportRows} r JOIN ${t[d.table]} m ON m.source_case_id=${sourceCase}
            LEFT JOIN ${versions} v ON v.raw_import_row_id=r.id AND v.batch_id=r.batch_id
            WHERE r.batch_id=? AND r.id IN (${qmarks(chunk.length)})
            AND r.validation_status IN ('PROCESSED','VALID') FOR UPDATE`,[b.id,...chunk]);
        }else{
          const extras=[d.date,...(d.end?[d.end]:[]),...(d.deriveTask||d.preserveTask?['task_order_id']:[]),...(d.accepted?['ingestion_status']:[]),...(d.table==='usVisaRawAgentOccupancy'?['data_grain','report_date_from','report_date_to','source_task_order','source_system']:[])];
          rows=await query(conn,`SELECT m.id,m.raw_import_row_id,r.validation_status,${[c.id,c.status,c.method,...new Set(extras)].map(x=>'m.'+x).join(',')} FROM ${t[d.table]} m JOIN ${t.usVisaRawImportRows} r ON r.id=m.raw_import_row_id AND r.batch_id=m.batch_id WHERE m.batch_id=? AND m.import_profile_id=? AND m.raw_import_row_id IN (${qmarks(chunk.length)}) FOR UPDATE`,[b.id,b.import_profile_id,...chunk]);
        }
        for(const row of rows){const k=str(row.raw_import_row_id),arr=found.get(k)||[];arr.push({domain:d,row});found.set(k,arr);}
      }
    }
    const plan={batch:b,groupKey,action,reason,employee:selected?{id:str(selected.id),sibsId:uid(selected.sibs_id),name:selected.kronos_name||selected.agent_name}:null,rows:[],skipped:[],alias:null};
    const skip=(rawRowId,message)=>plan.skipped.push({rawRowId,message});
    if(issues.some(x=>!x.raw_row_id))skip(null,'One or more legacy warnings lack a raw row reference.');
    for(const k of ids){if(active.has(k)){skip(k,'Already resolved.');continue;}const matches=found.get(k)||[];if(matches.length!==1){skip(k,matches.length?'Multiple canonical targets require review.':'No eligible canonical record found.');continue;}const item=matches[0],p=planRow(item.domain,item.row,ledger,action);if(p.skip){skip(k,p.skip);continue;}
      if(item.domain.email&&(!item.row.email_checksum||!item.row.source_modified_on)){skip(k,'Email version has no reliable source identity.');continue;}
      if(item.domain.email&&Number(item.row.email_is_current)&&(!same(item.row.current_sibs,p.before.sibs)||!same(item.row.current_status,p.before.status)||!same(item.row.current_method,p.before.method))){skip(k,'Current email attribution differs from the source version.');continue;}
      plan.rows.push({...item,...p,sourceIdentity:issueByRow.get(k).raw_value??'',sourceColumn:issueByRow.get(k).column_name});
    }
    if(input.saveSourceAlias){
      const aliasField={FUSECOM:'fusecom_name',FUSENET:'fusenet_name',HERODASH:'herodash_name',EMAIL:'msd_name',MS_DYNAMICS:'msd_name'}[b.source_system];
      // Only verified name columns, never personal IDs or login keys.
      if(!selected||!aliasField||identity.missingIssueId||!(['AGENT NAME','MODIFIED BY','CREATED BY'].includes(identity.normalizedColumn)||(identity.normalizedColumn==='SOURCE_AGENT_KEY'&&b.report_type==='AGENT_OCCUPANCY')))throw fail(`This source identity cannot be saved as an Employee Ledger alias. ${aliasAdvice}`,409,'ALIAS_UNAVAILABLE');
      const target=ledger.find(l=>same(l.id,selected.id));const value=String(issues[0].raw_value).trim();
      if(!target||ledger.length!==1)throw fail(`The selected employee has multiple or unverified Employee Ledger records. Please review the ledger before saving an alias. ${aliasAdvice}`,409,'ALIAS_LEDGER_REVIEW');
      if(value.length>191)throw fail(`The source name exceeds the supported alias length. ${aliasAdvice}`,409,'ALIAS_UNAVAILABLE');
      if(target[aliasField]&&normalizeMappingSourceIdentity(target[aliasField])!==identity.normalizedName)throw fail(`The selected employee already has a registered alias for this source system. Please review the existing alias in the Employee Ledger before saving a new one. ${aliasAdvice}`,409,'ALIAS_EXISTS');
      const collisions=await query(conn,`SELECT id FROM ${t.usVisaEmployeeLedger} WHERE id<>? AND UPPER(TRIM(REGEXP_REPLACE(COALESCE(${aliasField},''),'[[:space:]]+',' ')))=? LIMIT 1 FOR UPDATE`,[selected.id,identity.normalizedName]);
      if(collisions.length)throw fail(`This source alias is already assigned to another Employee Ledger record. Please verify the selected employee and existing alias. ${aliasAdvice}`,409,'ALIAS_COLLISION');
      plan.alias={field:aliasField,value,ledgerId:str(selected.id),previous:str(target[aliasField])};
    }
    return plan;
  }
  const present=plan=>({employee:plan.employee,eligibleRows:plan.rows.length,skippedRows:plan.skipped.length,skipped:plan.skipped.slice(0,50),alias:plan.alias?{field:plan.alias.field,value:plan.alias.value}:null,previewToken:previewFingerprint(plan)});
  async function writeCanonical(conn,d,row,before,after){
    const c=cols(d);const fields=[c.id,c.status,c.method,...(d.deriveTask?['task_order_id']:[])];const vals=[after.sibs,after.status,after.method,...(d.deriveTask?[after.task]:[])];const prev=[before.sibs,before.status,before.method,...(d.deriveTask?[before.task]:[])];
    if(d.email&&!Number(row.email_is_current))return;
    if(fields.every((_,i)=>same(vals[i],prev[i]))){
      const matches=await query(conn,`SELECT id FROM ${t[d.table]} WHERE id=? ${d.email?'AND source_row_checksum=?':'AND raw_import_row_id=? AND batch_id=?'} AND ${fields.map(x=>x+' <=> ?').join(' AND ')} FOR UPDATE`,[row.id,...(d.email?[row.email_checksum]:[row.raw_import_row_id,row.batch_id]),...prev]);
      if(matches.length!==1)throw fail('Canonical mapping changed. Refresh and preview again.');return;
    }
    const result=await query(conn,`UPDATE ${t[d.table]} SET ${fields.map(x=>x+'=?').join(',')} WHERE id=? ${d.email?'AND source_row_checksum=?':'AND raw_import_row_id=? AND batch_id=?'} AND ${fields.map(x=>x+' <=> ?').join(' AND ')}`,[...vals,row.id,...(d.email?[row.email_checksum]:[row.raw_import_row_id,row.batch_id]),...prev]);
    if(Number(result.affectedRows)!==1)throw fail('Canonical mapping changed. Refresh and preview again.');
    const saved=await query(conn,`SELECT id FROM ${t[d.table]} WHERE id=? AND ${fields.map(x=>x+' <=> ?').join(' AND ')} FOR UPDATE`,[row.id,...vals]);
    if(saved.length!==1)throw fail('Database did not preserve the requested mapping values. Verify column constraints.');
  }
  return {
    async search(batchId,search){const s=String(search??'').trim().slice(0,100);if(!s)return [];return withLock(async conn=>{await batch(conn,batchId);return query(conn,`SELECT id,sibs_id,kronos_name,agent_name,task_order,status,us_visa_join_date,us_visa_departure_date FROM ${t.usVisaEmployeeLedger} WHERE TRIM(COALESCE(sibs_id,''))<>'' AND (sibs_id LIKE ? OR kronos_name LIKE ? OR agent_name LIKE ?) ORDER BY kronos_name,id LIMIT 50`,Array(3).fill('%'+s+'%'));});},
    preview(batchId,key,input){return withLock(async conn=>present(await loadPlan(conn,batchId,key,input)));},
    resolve(batchId,key,input,actor){if(!actor)throw fail('Authenticated employee identity is required.',403);return withLock(async conn=>{const p=await loadPlan(conn,batchId,key,input);if(!p.rows.length||input.previewToken!==previewFingerprint(p))throw fail('No eligible records or preview is stale. Preview again.');const group=randomUUID();
      await ensureTransactional(conn,p.rows.map(item=>t[item.domain.table]),Boolean(p.alias));
      for(const item of p.rows){const {domain:d,row,before,after}=item;row.batch_id=p.batch.id;
        await writeCanonical(conn,d,row,before,after);
        await query(conn,`INSERT INTO ${audit} (resolution_group_id,batch_id,raw_import_row_id,import_profile_id,canonical_domain,canonical_record_id,email_version_id,email_checksum,email_source_modified_on,source_column,source_identity,previous_sibs_id,resolved_sibs_id,previous_mapping_status,resolved_mapping_status,previous_mapping_method,resolved_mapping_method,previous_task_order,resolved_task_order,resolution_type,resolved_by_sibs_id,resolution_reason) VALUES (${qmarks(22)})`,[group,p.batch.id,row.raw_import_row_id,p.batch.import_profile_id,d.table,row.id,row.email_version_id??null,row.email_checksum??null,d.email?row.source_modified_on:null,item.sourceColumn,item.sourceIdentity,before.sibs,after.sibs,before.status,after.status,before.method,after.method,before.task,after.task,p.action,actor,p.reason]);
      }
      if(p.alias&&!String(p.alias.previous??'').trim())await query(conn,`UPDATE ${t.usVisaEmployeeLedger} SET ${p.alias.field}=? WHERE id=? AND (${p.alias.field} IS NULL OR TRIM(${p.alias.field})='')`,[p.alias.value,p.alias.ledgerId]);
      return {resolutionGroupId:group,affectedRows:p.rows.length,skippedRows:p.skipped.length,aliasSaved:Boolean(p.alias&&!String(p.alias.previous??'').trim())};});},
    async list(batchId,{limit=25,offset=0,search=''}={}){
      const batchKey=id(batchId),args=[batchKey],filter=String(search).trim().slice(0,150);
      // Keep one row per resolution action. A ledger can contain several dated
      // assignments for the same SIBS ID, so never join its rows directly to audit rows.
      const ledgerMatch=(alias,sibs)=>`CAST(TRIM(${alias}.sibs_id) AS BINARY)=CAST(TRIM(${sibs}) AS BINARY)`;
      let where='a.batch_id=?';
      if(filter){
        where+=` AND EXISTS (SELECT 1 FROM ${audit} hit WHERE hit.batch_id=a.batch_id AND hit.resolution_group_id=a.resolution_group_id AND (hit.source_identity LIKE ? OR hit.resolved_sibs_id LIKE ? OR hit.resolution_reason LIKE ? OR EXISTS (SELECT 1 FROM ${t.usVisaEmployeeLedger} l WHERE ${ledgerMatch('l','hit.resolved_sibs_id')} AND (l.kronos_name LIKE ? OR l.agent_name LIKE ?))))`; 
        args.push(...Array(5).fill('%'+filter+'%'));
      }
      const [count]=await query(db,`SELECT COUNT(DISTINCT a.resolution_group_id) AS total FROM ${audit} a WHERE ${where}`,args);
      const [summary]=await query(db,`SELECT COUNT(DISTINCT CASE WHEN resolution_type='MAP_EMPLOYEE' THEN resolution_group_id END) AS mappedGroups, COUNT(*) AS resolvedRows, COUNT(DISTINCT CASE WHEN resolution_type='CONFIRM_NON_SIBS' THEN resolution_group_id END) AS nonSibsGroups FROM ${audit} WHERE batch_id=? AND reversed_at IS NULL`,[batchKey]);
      const data=await query(db,`SELECT g.*, (SELECT COALESCE(NULLIF(TRIM(l.kronos_name),''),NULLIF(TRIM(l.agent_name),'')) FROM ${t.usVisaEmployeeLedger} l WHERE ${ledgerMatch('l','g.sibsId')} AND COALESCE(NULLIF(TRIM(l.kronos_name),''),NULLIF(TRIM(l.agent_name),'')) IS NOT NULL ORDER BY l.id DESC LIMIT 1) AS mappedEmployeeName FROM (SELECT a.resolution_group_id AS resolutionId,MIN(a.source_identity) AS sourceEmployee,MIN(a.source_column) AS sourceColumn,MIN(a.resolved_sibs_id) AS sibsId,MIN(a.resolution_type) AS resolutionType,MIN(a.resolved_by_sibs_id) AS resolvedBy,MIN(a.resolution_reason) AS reason,MIN(a.created_at) AS createdAt,MAX(a.reversed_at) AS reversedAt,MAX(a.reversed_by_sibs_id) AS reversedBy,COUNT(*) AS affectedRows FROM ${audit} a WHERE ${where} GROUP BY a.resolution_group_id ORDER BY createdAt DESC,resolutionId LIMIT ? OFFSET ?) g ORDER BY g.createdAt DESC,g.resolutionId`,[...args,limit,offset]);
      return {total:Number(count?.total||0),data,summary:{mappedGroups:Number(summary?.mappedGroups||0),resolvedRows:Number(summary?.resolvedRows||0),nonSibsGroups:Number(summary?.nonSibsGroups||0)}};
    },
    undo(batchId,group,actor){if(!actor||!/^[a-f0-9-]{36}$/.test(group))throw fail('Invalid undo request.',400);return withLock(async conn=>{const b=await batch(conn,batchId);const records=await query(conn,`SELECT * FROM ${audit} WHERE batch_id=? AND resolution_group_id=? AND reversed_at IS NULL ORDER BY id FOR UPDATE`,[b.id,group]);if(!records.length)throw fail('Resolution was not found or has already been reversed.',404);
      const domains=DOMAINS[b.report_type]||[];if(records.some(a=>!domains.some(d=>d.table===a.canonical_domain)))throw fail('Canonical domain changed.');
      await ensureTransactional(conn,records.map(a=>t[a.canonical_domain]));
      for(const a of records){const d=DOMAINS[b.report_type]?.find(x=>x.table===a.canonical_domain);if(!d)throw fail('Canonical domain changed.');const before={sibs:a.resolved_sibs_id,status:a.resolved_mapping_status,method:a.resolved_mapping_method,task:a.resolved_task_order},after={sibs:a.previous_sibs_id,status:a.previous_mapping_status,method:a.previous_mapping_method,task:a.previous_task_order};let row={id:a.canonical_record_id,batch_id:b.id,raw_import_row_id:a.raw_import_row_id,email_checksum:a.email_checksum};
        if(d.email){
          const [current]=await query(conn, a.email_version_id
            ? `SELECT m.id,(m.source_row_checksum=v.source_row_checksum AND m.source_modified_on=v.source_modified_on) AS email_is_current FROM ${versions} v JOIN ${t[d.table]} m ON m.id=v.email_case_id WHERE v.id=? AND v.batch_id=? AND m.id=? FOR UPDATE`
            : `SELECT m.id,(m.source_row_checksum=JSON_UNQUOTE(JSON_EXTRACT(r.row_json,'$."(Do Not Modify) Row Checksum"'))) AS email_is_current FROM ${t.usVisaRawImportRows} r JOIN ${t[d.table]} m ON m.source_case_id=LOWER(TRIM(JSON_UNQUOTE(JSON_EXTRACT(r.row_json,'$."(Do Not Modify) Case"')))) WHERE r.id=? AND r.batch_id=? AND m.id=? FOR UPDATE`,
            [a.email_version_id??a.raw_import_row_id,b.id,row.id]);
          if(current.length!==1)throw fail('Email source evidence no longer exists.');
          row.email_is_current=current.email_is_current;
        }
        await writeCanonical(conn,d,row,before,after);
      }
      await query(conn,`UPDATE ${audit} SET reversed_at=CURRENT_TIMESTAMP,reversed_by_sibs_id=? WHERE batch_id=? AND resolution_group_id=? AND reversed_at IS NULL`,[actor,b.id,group]);return {affectedRows:records.length};});}
  };
}
