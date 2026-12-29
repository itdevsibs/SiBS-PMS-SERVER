import test from 'node:test';
import assert from 'node:assert/strict';
import {pmsDb} from '../src/config/db.js';
import {insertEmailCasesWithDuplicateProtection,updateEmailCaseFromSourceVersion} from '../src/repositories/usVisa/email/usVisaEmailCaseRepository.js';
const UUID='a5e61924-e9bc-f111-a3d0-001dd8037a47';
const base={id:272356,source_case_id:UUID,source_row_checksum:'ck-A',source_modified_on:'2026-10-01 10:00:00',
  source_content_hash:'h-A',owner_raw:'US Embassy Manila',created_on:'2026-10-01 08:00:00',
  modified_by_raw:'Agent A',modified_by_sibs_id:'0067',modified_by_mapping_status:'MATCHED',
  modified_by_mapping_method:'SOURCE_ALIAS',case_number:'CASE-001',status:'Active',
  resolution_date:null,description_json:JSON.stringify({description:'Applicant inquiry'}),
  country_region:'Philippines',case_age:0,escalated_on:null};
const newer={...base,source_row_checksum:'ck-B',source_modified_on:'2026-10-05 10:00:00',
  source_content_hash:'h-B',status:'Resolved',resolution_date:'2026-10-05 11:00:00',
  modified_by_sibs_id:null,modified_by_mapping_status:'UNMATCHED',modified_by_mapping_method:null,
  has_description:true,has_case_number:true,batchId:329,rawImportRowId:866694};
function harness(seed=base){let row=structuredClone(seed),entries=[],snap,commit=0,rollback=0;const logs=[];
  const conn={beginTransaction:async()=>snap=structuredClone(row),commit:async()=>commit++,rollback:async()=>{row=snap;rollback++},release:()=>{},query:async(sql,args=[])=>{
    logs.push({sql,args});assert.equal((sql.match(/\?/g)||[]).length,args.length,sql);
    if(sql.startsWith('SELECT *')&&sql.includes('source_case_id'))return [[row]];
    if(sql.startsWith('SELECT *')&&sql.includes('WHERE id'))return [[row]];
    if(sql.startsWith('UPDATE')&&sql.includes('us_visa_raw_email_cases')){
      const fields=[...sql.matchAll(/`([^`]+)` = \?/g)].map(m=>m[1]);
      fields.forEach((col,index)=>row[col]=args[index]);return [{affectedRows:1}];
    }
    if(sql.startsWith('INSERT INTO')&&sql.includes('us_visa_email_case_versions')){
      const payload=JSON.parse(args.at(-1));entries.push(payload);return [{insertId:1}];
    }
    if(sql.startsWith('INSERT INTO')&&sql.includes('us_visa_raw_email_cases'))return [{insertId:1}];
    throw new Error('unexpected SQL '+sql);
  }};
  const previous=pmsDb.getConnection;pmsDb.getConnection=async()=>conn;
  return {restore:()=>pmsDb.getConnection=previous,logs,entries,get row(){return row},get commits(){return commit},get rollbacks(){return rollback}};
}
test('new case insert never writes a redundant INSERT version', {concurrency:false},async()=>{
  const h=harness();try {await insertEmailCasesWithDuplicateProtection([{...newer,source_case_id:UUID}]);
    assert.equal(h.entries.length,0);assert.equal(h.commits,1);
    assert.equal(h.logs.filter(x=>x.sql.includes('INSERT INTO')).length,1);
  } finally{h.restore();}
});
test('newer source updates only mutable fields and writes compact change history', {concurrency:false},async()=>{
  const h=harness();try {const result=await updateEmailCaseFromSourceVersion(newer);
    assert.equal(result.updated,true);assert.equal(h.commits,1);assert.equal(h.row.owner_raw,base.owner_raw);
    assert.equal(h.row.modified_by_sibs_id,'0067');assert.equal(h.row.resolution_date,newer.resolution_date);
    assert.equal(h.entries[0].schema,'USV_EMAIL_CHANGESET_V1');
    assert.deepEqual(h.entries[0].changed_fields.resolution_date,{previous:null,new:newer.resolution_date});
    assert.equal('previous_state_json' in h.entries[0],false);
    assert.equal(h.entries[0].attribution.modified_by_sibs_id,'0067');
  } finally{h.restore();}
});
test('immutable Modified By conflict leaves canonical unchanged and rolls back', {concurrency:false},async()=>{
  const h=harness();try {const result=await updateEmailCaseFromSourceVersion({...newer,modified_by_raw:'Other Agent'});
    assert.equal(result.updated,false);assert.equal(result.classification,'VERSION_CONFLICT');
    assert.equal(h.row.status,'Active');assert.equal(h.entries.length,0);assert.equal(h.rollbacks,1);
  } finally{h.restore();}
});
