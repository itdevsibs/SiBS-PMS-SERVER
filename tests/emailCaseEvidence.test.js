import test from 'node:test';
import assert from 'node:assert/strict';
import {emailCaseIdentityHash,planEmailCanonicalUpdate,compactEmailChanges,
  readEmailSourceEvidence,reconstructEmailCaseFromSources,EMAIL_CASE_CHANGESET_SCHEMA} from '../src/services/imports/usVisa/emailRawData/emailCaseEvidence.js';

const ID='a5e61924-e9bc-f111-a3d0-001dd8037a47';
const raw=(batch,row,when,status,resolution=null,other={})=>({
  id:batch*10+row,batch_id:batch,excel_row_number:row+1,import_profile_id:12,
  row_json:{'(Do Not Modify) Case':ID,'(Do Not Modify) Row Checksum':`checksum-${when}`,
    '(Do Not Modify) Modified On':`${when} 11:00:00`,Owner:'US Embassy Manila',
    Status:status,'Modified By':'Agent A','Created On':'2026-10-01 08:00:00',
    'Case Number':'CASE-001','Resolution Date':resolution,Description:'Applicant inquiry',...other}
});
const [A,B,C]=[
  raw(328,1,'2026-10-01','Active'),
  raw(329,1,'2026-10-05','Resolved','2026-10-05 12:00:00'),
  raw(330,1,'2026-10-07','Resolved','2026-10-07 12:00:00')];
const reconstructed=sources=>reconstructEmailCaseFromSources(sources,{sourceCaseId:ID});
test('hash is stable for CRM case identity, never source version',()=>{
  assert.equal(emailCaseIdentityHash(ID),emailCaseIdentityHash(ID.toUpperCase()));
  assert.equal(emailCaseIdentityHash(ID).length,64);
  assert.equal(emailCaseIdentityHash(''),null);
});
test('raw evidence is parsed without overwriting source JSON',()=>{
  const before=structuredClone(A.row_json),evidence=readEmailSourceEvidence(A);
  assert.equal(evidence.source_case_id,ID);assert.equal(evidence.status,'Active');
  assert.deepEqual(A.row_json,before);
});
test('newer records create only a compact, changed-field update',()=>{
  const existing={...readEmailSourceEvidence(A),modified_by_sibs_id:'123',modified_by_mapping_status:'MATCHED'};
  const incoming={...readEmailSourceEvidence(B),modified_by_sibs_id:null,modified_by_mapping_status:'UNMATCHED'};
  const plan=compactEmailChanges({existing,incoming});
  assert.deepEqual(plan.conflicts,[]);
  assert.equal(plan.changes.resolution_date.previous,null);
  assert.equal(plan.changes.status.new,'Resolved');
  assert.equal(plan.payload.schema,EMAIL_CASE_CHANGESET_SCHEMA);
  assert.equal(plan.payload.attribution.modified_by_mapping_status,'MATCHED');
  assert.equal(plan.payload.attribution.modified_by_sibs_id,'123');
  assert.equal('previous_state_json' in plan.payload,false);
  assert.equal('owner_raw' in plan.payload.changed_fields,false);
});
test('immutable case identity, owner, creator and modifier conflicts fail closed',()=>{
  const existing=readEmailSourceEvidence(A);
  for(const [key,value] of [['owner_raw','Different owner'],['created_on','2026-10-02 08:00:00'],
    ['modified_by_raw','Agent B'],['case_number','CASE-002'],['source_case_id','other']]) {
    assert.ok(planEmailCanonicalUpdate(existing,{...readEmailSourceEvidence(B),[key]:value}).conflicts.includes(key));
  }
});
test('deleting the update revokes resolution date, while raw original stays intact',()=>{
  const state=reconstructed([A]);assert.equal(state.status,'Active');assert.equal(state.resolution_date,null);
  assert.equal(state.batch_id,328);assert.equal(state.raw_import_row_id,A.id);
});
test('deleting an intermediate batch keeps later independently supported resolution',()=>{
  const state=reconstructed([A,C]);assert.equal(state.status,'Resolved');
  assert.equal(state.resolution_date,'2026-10-07 12:00:00');assert.equal(state.batch_id,328);
});
test('deleting latest batch restores the second upload',()=>{
  const state=reconstructed([A,B]);assert.equal(state.resolution_date,'2026-10-05 12:00:00');
});
test('deleting original batch retains canonical case with surviving source ownership',()=>{
  const state=reconstructed([B,C]);assert.equal(state.batch_id,329);
  assert.equal(state.raw_import_row_id,B.id);assert.equal(state.resolution_date,'2026-10-07 12:00:00');
});
test('deleting every source removes canonical case',()=>assert.equal(reconstructed([]),null));
test('duplicate source evidence does not change current canonical state',()=>{
  const state=reconstructed([A,B,{...B,id:999,batch_id:999}]);
  assert.equal(state.resolution_date,'2026-10-05 12:00:00');
});
test('conflicting same-timestamp evidence fails closed',()=>{
  const conflict={...B,id:999,batch_id:999,row_json:{...B.row_json,Status:'Active'}};
  assert.throws(()=>reconstructed([A,B,conflict]),{code:'EMAIL_RECONSTRUCTION_CONFLICT'});
});
test('immutable identity conflict during reconstruction fails closed',()=>{
  const conflict={...B,row_json:{...B.row_json,Owner:'Different owner'}};
  assert.throws(()=>reconstructed([A,conflict]),{code:'EMAIL_RECONSTRUCTION_IMMUTABLE_CONFLICT'});
});
