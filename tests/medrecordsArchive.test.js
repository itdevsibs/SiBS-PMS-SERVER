import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createMedRecordsMysqlDouble} from './helpers/medrecordsMysqlDouble.js';
const maybe=async p=>import(p).catch(e=>{if(e.code==='ERR_MODULE_NOT_FOUND')return {};throw e;});
const [svc,pol,batch,raw,store]=await Promise.all([
 maybe('../src/services/imports/medrecords/medrecordsRawIngestionService.js'),maybe('../src/services/imports/medrecords/medrecordsPolicy.js'),maybe('../src/repositories/medrecords/medrecordsImportBatchRepository.js'),maybe('../src/repositories/medrecords/medrecordsRawImportRowRepository.js'),maybe('../src/services/imports/medrecords/medrecordsPrivateFileStore.js')]);
const scope={accountId:999,sourceTenant:'unit.example.test',actorId:'test-importer'};
const buffer=Buffer.from('Agent;Agent_Custom_Id;Status;Date;Duration;Interval;Location;Active_Call_Key\n  Synthetic  ;;talking;2026-01-01 00:00:00;0009;00;;opaque\n  Synthetic  ;;talking;2026-01-01 00:00:00;0009;00;;opaque');
async function setup(t,policyOverrides={}){assert.equal(typeof svc.createMedRecordsRawIngestionService,'function');const root=await fs.mkdtemp(path.join(os.tmpdir(),'mr-archive-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const policy=pol.validateMedRecordsPolicy({enabled:true,accountId:999,sourceTenant:'unit.example.test',privateStorageRoot:root,...policyOverrides});
 const db=createMedRecordsMysqlDouble();const repos={batches:batch.createMedRecordsImportBatchRepository({databaseName:'isolated_test'}),rawRows:raw.createMedRecordsRawImportRowRepository({databaseName:'isolated_test'})};
 const service=svc.createMedRecordsRawIngestionService({pool:db,policy,repositories:repos,fileStore:store.createMedRecordsPrivateFileStore({root,publicRoots:[]})});
 const input={scope,buffer,filename:'synthetic.csv',sourceType:'AGENT_ACTIVITY',coverageStart:'2026-01-01 00:00:00',coverageEnd:'2026-02-01 00:00:00'};
 return {db,service,input,policy,repos,root};}
test('archive atomically preserves complete duplicate source rows in RAW_SAVED, not report-ready',async t=>{
 const {db,service,input}=await setup(t);const r=await service.archive(input);
 assert.equal(r.status,'RAW_SAVED');assert.equal(r.reportReady,false);assert.equal(r.rawRows,2);assert.equal(db.batches.length,1);assert.equal(db.rows.length,2);
 assert.deepEqual(JSON.parse(db.rows[0].row_json),{Agent:'  Synthetic  ',Agent_Custom_Id:'',Status:'talking',Date:'2026-01-01 00:00:00',Duration:'0009',Interval:'00',Location:'',Active_Call_Key:'opaque'});
 assert.ok(db.rows.every(row=>row.batch_id===r.batchId&&row.account_id===999&&row.validation_status==='PENDING'));
 assert.ok(db.connections.every(c=>c.released&&c.timezone==='+08:00'));
});
test('SQL failure and persisted-count mismatch roll back both parent and rows; retry is safe',async t=>{
 const {db,service,input}=await setup(t);db.failRaw=true;await assert.rejects(service.archive(input),e=>e.code==='MEDRECORDS_UNAVAILABLE'&&!e.message.includes('untrusted'));
 assert.equal(db.batches.length,0);assert.equal(db.rows.length,0);db.failRaw=false;db.badCount=true;
 await assert.rejects(service.archive(input),e=>e.code==='PERSISTED_ROW_COUNT_MISMATCH');assert.equal(db.batches.length,0);db.badCount=false;
 assert.equal((await service.archive(input)).rawRows,2);assert.equal(db.rows.length,2);
});
test('same-file sequential and concurrent requests archive once under the scoped lock',async t=>{
 const {db,service,input}=await setup(t);const [a,b]=await Promise.all([service.archive(input),service.archive(input)]);
 assert.equal(a.batchId,b.batchId);assert.equal(db.batches.length,1);assert.equal(db.rows.length,2);assert.equal([a,b].filter(x=>x.duplicate).length,1);
 assert.equal((await service.archive(input)).duplicate,true);assert.equal(db.rows.length,2);
});
test('lost successful COMMIT acknowledgement reconciles without FAILED overwrite or duplicate insert',async t=>{
 const {db,service,input}=await setup(t);db.commitFault='after';const r=await service.archive(input);
 assert.equal(r.reconciled,true);assert.equal(r.status,'RAW_SAVED');assert.equal(db.batches.length,1);assert.equal(db.rows.length,2);assert.ok(db.connections.some(c=>c.destroyed));
});
test('uncommitted lost acknowledgement stays retryable; no guessed failed/successful batch',async t=>{
 const {db,service,input}=await setup(t);db.commitFault='before';await assert.rejects(service.archive(input),e=>e.code==='COMMIT_OUTCOME_UNKNOWN');assert.equal(db.batches.length,0);
 assert.equal((await service.archive(input)).rawRows,2);assert.equal(db.batches.length,1);
});
test('unapproved policy and wrong scope stop before storage or SQL',async t=>{
 const {db,service,input,repos}=await setup(t);await assert.rejects(service.archive({...input,scope:{...scope,accountId:998}}),e=>e.status===403);assert.equal(db.connections.length,0);
 const disabled=svc.createMedRecordsRawIngestionService({pool:db,policy:{enabled:false},repositories:repos,fileStore:{put(){throw Error('must not run');}}});
 await assert.rejects(disabled.archive(input),e=>e.code==='INGESTION_DISABLED');assert.equal(db.connections.length,0);
});
test('duplicate uploads restore missing original bytes and reject corrupt retained originals',async t=>{
 const {db,service,input,root}=await setup(t);await service.archive(input);const target=path.join(root,db.batches[0].original_file_ref);
 await fs.unlink(target);assert.equal((await service.archive(input)).duplicate,true);assert.deepEqual(await fs.readFile(target),buffer);
 await fs.writeFile(target,'corrupt');await assert.rejects(service.archive(input),e=>e.code==='PRIVATE_FILE_CONFLICT');assert.equal(db.rows.length,2);
});
test('source timezone policy path persists VERIFIED vs UNVERIFIED and rejects invalid zones',async t=>{
 const {db:unverifiedDb,service:unverifiedSvc,input:unverifiedInput}=await setup(t);
 const unverifiedResult=await unverifiedSvc.archive(unverifiedInput);
 assert.equal(unverifiedResult.timezoneStatus,'UNVERIFIED');assert.equal(unverifiedDb.batches[0].source_timezone,null);
 const {db:verifiedDb,service:verifiedSvc,input:verifiedInput}=await setup(t,{sourceTimezone:'Etc/UTC'});
 const verifiedResult=await verifiedSvc.archive(verifiedInput);
 assert.equal(verifiedResult.timezoneStatus,'VERIFIED');assert.equal(verifiedDb.batches[0].source_timezone,'Etc/UTC');
 assert.equal((await verifiedSvc.getBatch(scope,verifiedResult.batchId)).timezoneStatus,'VERIFIED');
 assert.throws(()=>pol.validateMedRecordsPolicy({enabled:true,accountId:999,sourceTenant:'unit.example.test',privateStorageRoot:path.resolve('tmp-unused'),sourceTimezone:'Invalid/Not_A_Timezone'}),e=>e.code==='INGESTION_DISABLED');
});
