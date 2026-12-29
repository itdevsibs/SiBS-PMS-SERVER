// Source-of-truth helpers shared by the Email importer and transactional batch deletion.
// The workbook's original row_json is never rewritten.
import {createHash} from 'node:crypto';
import {mapEmailRawDataRow} from './emailRawDataMapper.js';
import {validateCanonicalEmailRawDataRow} from './emailRawDataValidator.js';
import {normalizeEmailCountryFromOwner} from '../../../kpi/usVisa/email/emailCountryService.js';

export const EMAIL_CASE_CHANGESET_SCHEMA = 'USV_EMAIL_CHANGESET_V1';
export const EMAIL_CANONICAL_MUTABLE_COLUMNS = Object.freeze([
  'source_row_checksum','source_modified_on','status','case_age','resolution_date',
  'escalated_on','description_json','country_region','source_content_hash',
]);
export const EMAIL_CANONICAL_IMMUTABLE_COLUMNS = Object.freeze([
  'source_case_id','owner_raw','created_on','modified_by_raw','case_number',
]);
const norm = value => String(value ?? '').trim().replace(/\s+/g,' ').toLowerCase();
const equal = (a,b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const json = value => value == null ? null : typeof value === 'string' ? value : JSON.stringify(value);
const data = value => {if(typeof value === 'string') {try{return JSON.parse(value);}catch{return null;}} return value && typeof value==='object' ? value : null;};

export function emailCaseIdentityHash(sourceCaseId) {
  const id=norm(sourceCaseId);
  return id ? createHash('sha256').update(`USV_EMAIL_CASE:${id}`).digest('hex') : null;
}

// A newer CRM row must never silently change the four immutable business columns.
// A previously absent case number can be filled by a later export; a different
// nonblank case number, however, is a conflict requiring review.
export function planEmailCanonicalUpdate(existing, incoming) {
  const conflicts=[];
  for (const col of EMAIL_CANONICAL_IMMUTABLE_COLUMNS) {
    const old=existing[col], next=incoming[col];
    if (col==='case_number' && (next==null || next==='')) continue;
    if (col==='case_number' && (old==null || old==='')) continue;
    if (!equal(norm(old),norm(next))) conflicts.push(col);
  }
  if (conflicts.length) return {conflicts,changes:{}};
  const changes={};
  for(const col of EMAIL_CANONICAL_MUTABLE_COLUMNS) {
    if (col==='description_json' && !incoming.has_description) continue;
    if (col==='country_region' && incoming.country_region == null) continue;
    const next=col==='description_json' ? json(incoming[col]) : incoming[col] ?? null;
    const prev=col==='description_json' ? json(existing[col]) : existing[col] ?? null;
    if(!equal(prev,next)) changes[col]={previous:prev,new:next};
  }
  if ((existing.case_number == null || existing.case_number === '') && incoming.has_case_number && incoming.case_number) {
    changes.case_number={previous:existing.case_number ?? null,new:incoming.case_number};
  }
  // Keep any previously verified mapping. A fresh alias match may improve an
  // unmatched case, but must never overwrite a manual correction with UNMATCHED.
  const oldStatus=String(existing.modified_by_mapping_status || '').toUpperCase();
  const newStatus=String(incoming.modified_by_mapping_status || '').toUpperCase();
  if(oldStatus !== 'MATCHED' && newStatus === 'MATCHED') {
    for (const col of ['modified_by_sibs_id','modified_by_mapping_status','modified_by_mapping_method']) {
      if(!equal(existing[col],incoming[col])) changes[col]={previous:existing[col]??null,new:incoming[col]??null};
    }
  }
  return {conflicts,changes};
}

export function compactEmailChanges({existing,incoming}) {
  const planned=planEmailCanonicalUpdate(existing,incoming);
  if(planned.conflicts.length) return planned;
  // No full-state snapshots: retain only changed values, source identity is in
  // the version row, and immutable fields remain in canonical and raw evidence.
  return {conflicts:[],changes:planned.changes,payload:{schema:EMAIL_CASE_CHANGESET_SCHEMA,changed_fields:planned.changes,
    attribution:{modified_by_sibs_id:planned.changes.modified_by_sibs_id?.new??existing.modified_by_sibs_id??null,
      modified_by_mapping_status:planned.changes.modified_by_mapping_status?.new??existing.modified_by_mapping_status??null,
      modified_by_mapping_method:planned.changes.modified_by_mapping_method?.new??existing.modified_by_mapping_method??null}}};
}

export function readEmailSourceEvidence(raw) {
  const sourceJson=data(raw.row_json ?? raw.rowJson);
  if(!sourceJson) return null;
  const rowNo=Number(raw.excel_row_number ?? raw.excelRowNumber);
  const result=mapEmailRawDataRow({rowJson:sourceJson,excelRowNumber:rowNo});
  const record=result.mappedRow;
  if(result.conversionErrors.length || !validateCanonicalEmailRawDataRow({...record,modified_by_mapping_status:'UNMATCHED'}).isValid) return null;
  const c=normalizeEmailCountryFromOwner(record.owner_raw);
  record.country_region=c?.countryCode ? (c.countryCode==='KR'?'South Korea':c.countryName):null;
  record.source_content_hash=createHash('sha256').update(JSON.stringify({
    source_case_id:record.source_case_id,source_modified_on:record.source_modified_on,
    owner_raw:record.owner_raw,status:record.status,modified_by_raw:record.modified_by_raw,
    case_age:record.case_age,created_on:record.created_on,resolution_date:record.resolution_date,
    escalated_on:record.escalated_on,
    ...(record.has_case_number?{case_number:record.case_number}:{}),
    ...(record.has_description?{description_json:record.description_json}:{})
  })).digest('hex');
  return {...record,batch_id:raw.batch_id,raw_import_row_id:raw.id,
    import_profile_id:raw.import_profile_id,source_row_number:rowNo};
}

export function reconstructEmailCaseFromSources(rawSources,{sourceCaseId}={}) {
  const sources=rawSources.map(readEmailSourceEvidence).filter(Boolean)
    .filter(x=>!sourceCaseId || x.source_case_id===norm(sourceCaseId));
  if(!sources.length) return null;
  sources.sort((a,b)=>String(a.source_modified_on).localeCompare(String(b.source_modified_on)) ||
    Number(a.batch_id)-Number(b.batch_id) || Number(a.raw_import_row_id)-Number(b.raw_import_row_id));
  const seen=new Map();let current=null;
  for(const source of sources) {
    const time=source.source_modified_on;
    const prior=seen.get(time);
    if(prior){
      if(prior.source_row_checksum!==source.source_row_checksum || prior.source_content_hash!==source.source_content_hash){
        const e=new Error('Conflicting surviving Email source records have the same Modified On timestamp.');
        e.code='EMAIL_RECONSTRUCTION_CONFLICT';throw e;
      }
      continue;
    }
    seen.set(time,source);
    if(!current){ current={...source}; continue; }
    const plan=planEmailCanonicalUpdate(current,source);
    if(plan.conflicts.length){const e=new Error('Immutable Email case fields differ across surviving uploads.');e.code='EMAIL_RECONSTRUCTION_IMMUTABLE_CONFLICT';throw e;}
    for(const [key,value] of Object.entries(plan.changes))current[key]=value.new;
  }
  // The earliest surviving upload owns the import provenance, regardless of
  // whether its source modified timestamp is oldest among historical exports.
  const origin=sources.reduce((a,b)=>Number(a.batch_id)<Number(b.batch_id) ||
    (Number(a.batch_id)===Number(b.batch_id)&&Number(a.raw_import_row_id)<Number(b.raw_import_row_id))?a:b);
  return {...current,batch_id:origin.batch_id,raw_import_row_id:origin.raw_import_row_id,
    import_profile_id:origin.import_profile_id,source_row_number:origin.source_row_number};
}
