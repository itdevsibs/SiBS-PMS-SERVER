// Opt-in, synthetic-only engine tests. Never uses dotenv, DB2 or operational ZIPs.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
const configuration=process.env.MEDRECORDS_ISOLATED_TEST_CONFIG;
test('three-table MySQL schema rejects orphan/cross-scope/invalid-ledger records',{
  skip:configuration?false:'No explicitly authorized isolated MySQL test configuration supplied',
},async t=>{
  const config=JSON.parse(await fs.readFile(configuration,'utf8'));
  assert.equal(config.authorized,true);assert.equal(config.isolated,true);assert.ok(config.authorizationEvidenceRef);
  assert.ok(['127.0.0.1','localhost','::1'].includes(config.host));
  assert.match(config.database,/^medrecords_phase1_test_[a-z0-9_]+$/);
  const mysql=await import('mysql2/promise');
  const conn=await mysql.createConnection({host:config.host,port:config.port??3306,user:config.user,password:config.password,database:config.database,multipleStatements:false});
  const created=[];
  t.after(async()=>{try{for(const name of [...created].reverse())await conn.query('DROP TABLE `'+config.database+'`.`'+name+'`');}finally{await conn.end();}});
  const [existing]=await conn.query('SHOW TABLES');assert.equal(existing.length,0,'Test database must be dedicated and empty; never drop pre-existing tables');
  const migrations=['20261127_000025_create_medrecords_import_batches.sql','20261127_000026_create_medrecords_employee_ledger.sql','20261127_000027_create_medrecords_raw_import_rows.sql','20261127_000028_standardize_medrecords_column_names.sql'];
  for(const file of migrations){const original=await fs.readFile(new URL('../migrations/'+file,import.meta.url),'utf8');const sql=original.replaceAll('`pms_db`.','`'+config.database+'`.');const stmts=sql.split(';').map(s=>s.trim()).filter(s=>s&&!s.split('\n').every(l=>l.trim()===''||l.trim().startsWith('--')));for(const s of stmts)await conn.query(s);const m=file.match(/create_(.*)\.sql$/);if(m)created.push(m[1]);}
  const prefix='`'+config.database+'`.';
  const [[fk]]=await conn.query("SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=? AND TABLE_NAME='medrecords_raw_import_rows'",[config.database]);assert.equal(Number(fk.n),1);
  const [indexes]=await conn.query('SHOW INDEX FROM '+prefix+'medrecords_import_batches');assert.ok(indexes.some(i=>i.Key_name==='uq_mr_batch_file'&&i.Non_unique===0));
  const batchSql='INSERT INTO '+prefix+'medrecords_import_batches (account_id,source_tenant,source_type,parser_version,source_filename,file_hash,file_size,original_file_ref,coverage_start_at,coverage_end_at,expected_row_count,uploaded_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)';
  const batchArgs=[999,'unit.example.test','AGENT_ACTIVITY','synthetic-v1','synthetic.csv',Buffer.alloc(32,1),1,'synthetic/ref','2026-01-01 00:00:00','2026-02-01 00:00:00',1,'synthetic-test'];
  const [insert]=await conn.query(batchSql,batchArgs);const id=insert.insertId;
  await assert.rejects(conn.query(batchSql,batchArgs),e=>e.code==='ER_DUP_ENTRY');
  const rawSql='INSERT INTO '+prefix+'medrecords_raw_import_rows (account_id,source_tenant,batch_id,source_row_number,row_json,row_sha256) VALUES (?,?,?,?,?,?)';
  for(const args of [[999,'unit.example.test',id+1000],[998,'unit.example.test',id],[999,'different.example.test',id]])await assert.rejects(conn.query(rawSql,[...args,2,'{}',Buffer.alloc(32,2)]),e=>e.code==='ER_NO_REFERENCED_ROW_2');
  await conn.query(rawSql,[999,'unit.example.test',id,2,JSON.stringify({Agent:'Synthetic',Agent_Custom_Id:'',Status:'login',Date:'2026-01-01 00:00:00',Duration:'0',Interval:'00',Location:'',Active_Call_Key:''}),Buffer.alloc(32,2)]);
  const [[row]]=await conn.query('SELECT row_json FROM '+prefix+'medrecords_raw_import_rows');assert.equal((typeof row.row_json==='string'?JSON.parse(row.row_json):row.row_json).Agent_Custom_Id,'');
  const ledgerSql='INSERT INTO '+prefix+'medrecords_employee_ledger (account_id,source_tenant,agent_name,agent_name_key,effective_from,mapping_status,created_by,updated_by) VALUES (?,?,?,?,?,?,?,?)';
  await conn.query(ledgerSql,[999,'unit.example.test','Synthetic','SYNTHETIC','2026-01-01','UNMAPPED','synthetic-test','synthetic-test']);
  await assert.rejects(conn.query(ledgerSql,[999,'unit.example.test','Other','OTHER','2026-01-01','MATCHED','synthetic-test','synthetic-test']),e=>e.code==='ER_CHECK_CONSTRAINT_VIOLATED');
  await assert.rejects(conn.query('DELETE FROM '+prefix+'medrecords_import_batches WHERE id=?',[id]),e=>e.code==='ER_ROW_IS_REFERENCED_2');
  const os=await import('node:os');
  const pool=mysql.createPool({host:config.host,port:config.port??3306,user:config.user,password:config.password,database:config.database,waitForConnections:true,connectionLimit:4,timezone:'+00:00',dateStrings:true});
  const tmpRoot=await fs.mkdtemp(path.join(os.tmpdir(),'mr-mysql-int-'));
  try{
    const [{MEDRECORDS_HEADERS},{createMedRecordsRawIngestionService},{validateMedRecordsPolicy},{createMedRecordsPrivateFileStore},{createMedRecordsImportBatchRepository},{createMedRecordsRawImportRowRepository},{createMedRecordsEmployeeLedgerRepository}]=await Promise.all([
      import('../src/services/imports/medrecords/medrecordsCsvParser.js'),
      import('../src/services/imports/medrecords/medrecordsRawIngestionService.js'),
      import('../src/services/imports/medrecords/medrecordsPolicy.js'),
      import('../src/services/imports/medrecords/medrecordsPrivateFileStore.js'),
      import('../src/repositories/medrecords/medrecordsImportBatchRepository.js'),
      import('../src/repositories/medrecords/medrecordsRawImportRowRepository.js'),
      import('../src/repositories/medrecords/medrecordsEmployeeLedgerRepository.js'),
    ]);
    const policy=validateMedRecordsPolicy({enabled:true,accountId:999,sourceTenant:'unit.example.test',privateStorageRoot:tmpRoot});
    const repos={batches:createMedRecordsImportBatchRepository({databaseName:config.database}),rawRows:createMedRecordsRawImportRowRepository({databaseName:config.database}),ledger:createMedRecordsEmployeeLedgerRepository({databaseName:config.database})};
    const service=createMedRecordsRawIngestionService({pool,policy,repositories:repos,fileStore:createMedRecordsPrivateFileStore({root:tmpRoot,publicRoots:[]})});
    const scope={accountId:999,sourceTenant:'unit.example.test',actorId:'tester'};
    const callsRow=MEDRECORDS_HEADERS.CALLS.map(h=>h==='Source Tenant'?'unit.example.test':(h==='Call ID'?'SYNTH-CALL-1':''));
    const callsCsv=Buffer.from([MEDRECORDS_HEADERS.CALLS,callsRow].map(r=>r.join(';')).join('\r\n'));
    const [a,b]=await Promise.all([
      service.archive({scope,buffer:callsCsv,filename:'calls-synthetic.csv',sourceType:'CALLS',coverageStart:'2026-01-01 00:00:00',coverageEnd:'2026-02-01 00:00:00'}),
      service.archive({scope,buffer:callsCsv,filename:'calls-synthetic.csv',sourceType:'CALLS',coverageStart:'2026-01-01 00:00:00',coverageEnd:'2026-02-01 00:00:00'}),
    ]);
    assert.equal(a.batchId,b.batchId);assert.equal([a,b].filter(x=>x.duplicate).length,1);assert.equal(a.status,'RAW_SAVED');
    const [[explainBatch]]=await pool.query('EXPLAIN SELECT id FROM `'+config.database+'`.`medrecords_import_batches` WHERE account_id=999 AND source_tenant=? AND source_type=? AND file_hash=?',['unit.example.test','CALLS',Buffer.alloc(32,1)]);
    assert.ok(explainBatch.key);
  }finally{await pool.end();await fs.rm(tmpRoot,{recursive:true,force:true});}
});
