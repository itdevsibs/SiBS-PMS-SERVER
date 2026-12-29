import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const source = (path) => readFileSync(new URL(path,import.meta.url),'utf8');
const uri = text => 'data:text/javascript;base64,'+Buffer.from(text).toString('base64');
// Execute the production functions with only the database dependency substituted.
const calls=[];
let failInsert=false, failRead=false, affectedRows=1;
const signedUser={id:100,username:'0042',gy_emp_id:99};
const verifiedActor={user_id:100,user_code:'0042',employee_id:99,sibs_id:'0042',name:'Test User',email:'test@example.test'};
let actorRows=[verifiedActor], failActor=false;
const mockConn={
 async query(sql,params=[]){calls.push({sql,params});
  if(failInsert&&sql.includes('INSERT INTO'))throw new Error('audit failure');
  if(failRead&&sql.includes('SELECT COUNT(*) AS total'))throw new Error('read failure');
  if(sql.includes('SELECT COUNT(*) AS total'))return [[{total:'2',imported:'1',removed:'1'}]];
  if(sql.includes('AS utc_created_at'))return [[{id:9,action:'imported',account:'US VISA',raw_data_title:'Call Details',file_name:'test.xlsx',message:'Imported test.xlsx',sibs_id:'0042',user_name:'Test User',log_date:'2026-12-10',utc_created_at:'2026-12-09 17:00:00'}]];
  if(sql.includes('SELECT DISTINCT account'))return [[{account:'US VISA'}]];
  if(sql.includes('SELECT GET_LOCK'))return [[{acquired:1}]];
  if(sql.includes('SELECT RELEASE_LOCK'))return [[{released:1}]];
  if(sql.includes('SELECT')&&sql.includes('b.*'))return [[{id:7,status:'COMPLETED',source_filename:'test.xlsx'}]];
  return [{affectedRows,insertId:9}];},
 async beginTransaction(){calls.push({sql:'BEGIN'});},async commit(){calls.push({sql:'COMMIT'});},async rollback(){calls.push({sql:'ROLLBACK'});},release(){calls.push({sql:'RELEASE'});}
};
const tables=new Proxy({importHistoryLogs:'`pms_db`.`import_history_logs`'},{get:(o,k)=>o[k]??k});
globalThis.__importHistoryTest={pmsDb:{query:mockConn.query.bind(mockConn),getConnection:async()=>mockConn},pmsTables:tables,kronosDb:{query:async(sql,params)=>{calls.push({sql,params});if(failActor)throw Object.assign(new Error('Kronos offline'),{code:'ECONNREFUSED'});return [actorRows];}},kronosTables:{user:'gy_user',employee:'gy_employee'},dbTable:(_db,table)=>table,PMS_DB_NAME:'pms_db'};
const config='const {pmsDb,pmsTables,kronosDb,kronosTables,dbTable,PMS_DB_NAME}=globalThis.__importHistoryTest;';
const repositorySource=source('./importHistoryRepository.js').replace(/^import .*?from "\.\.\/\.\.\/config\/db\.js";/m,config);
const repoUrl=uri(repositorySource),repo=await import(repoUrl);
const controller=await import(uri(source('../../controllers/shared/importHistoryController.js').replace('../../repositories/shared/importHistoryRepository.js',repoUrl)));
const role=await import(uri(source('../../middleware/roleMiddleware.js').replace('../services/auth/bodReportAccess.js',new URL('../../services/auth/bodReportAccess.js',import.meta.url).href).replace(/^import .*?from "\.\.\/config\/db\.js";/m,config)));
const entry={sibsId:'0042',userName:'Test User',action:'imported',account:'US VISA',rawDataTitle:'Call Details',fileName:'test.xlsx',message:'Imported test.xlsx'};
function res(){return {code:200,body:null,status(n){this.code=n;return this;},json(body){this.body=body;return this;}};}
test('strictly allow import and removal, including normalized case; reject unrelated activity',()=>{assert.equal(repo.normalizeImportAction(' Imported '),'imported');assert.equal(repo.normalizeImportAction('removed'),'removed');for(const action of ['dashboard-imported','login','mapped','',null])assert.throws(()=>repo.normalizeImportAction(action),{status:400});});
test('actor uses verified employee code, not either internal ID, preserves leading zeroes',async()=>{
  calls.length=0;const actor=await repo.resolveImportHistoryActor({user:signedUser,headers:{}});
  assert.equal(actor.sibsId,'0042');assert.equal(actor.userName,'Test User');assert.equal(actor.userEmail,'test@example.test');
  assert.match(calls[0].sql,/e\.gy_emp_code AS sibs_id/);assert.match(calls[0].sql,/WHERE u\.gy_user_id = \? LIMIT 2/);assert.deepEqual(calls[0].params,['100']);
});
test('actor lookup ignores spoofed body fields',async()=>{const actor=await repo.resolveImportHistoryActor({user:signedUser,body:{userId:'spoof',sibsId:'spoof',userName:'spoof'},headers:{}});assert.equal(actor.sibsId,'0042');assert.equal(actor.userName,'Test User');});
test('missing signed user ID or code cannot trigger lookup or fallback',async()=>{calls.length=0;for(const user of [{id:99},{username:'0042'},{id:'bad',username:'0042'},{}])await assert.rejects(()=>repo.resolveImportHistoryActor({user}),{status:403});assert.equal(calls.length,0);});
test('missing employee record is rejected',async()=>{actorRows=[];try{await assert.rejects(()=>repo.resolveImportHistoryActor({user:signedUser}),{status:403});}finally{actorRows=[verifiedActor];}});
test('multiple employee records are rejected even if codes agree',async()=>{actorRows=[verifiedActor,{...verifiedActor,employee_id:101}];try{await assert.rejects(()=>repo.resolveImportHistoryActor({user:signedUser}),{status:403});}finally{actorRows=[verifiedActor];}});
test('signed identity mismatch or blank employee code never falls back',async()=>{for(const changes of [{user_id:101},{user_code:'0043'},{sibs_id:'0043'},{sibs_id:''},{employee_id:101},{employee_id:null}]){actorRows=[{...verifiedActor,...changes}];try{await assert.rejects(()=>repo.resolveImportHistoryActor({user:signedUser}),{status:403});}finally{actorRows=[verifiedActor];}}});
test('optional signed employee record ID may be absent; authoritative joined code still required',async()=>{assert.equal((await repo.resolveImportHistoryActor({user:{id:100,username:'0042'}})).sibsId,'0042');});
test('Kronos failure returns 503 without substituting signed code or internal ID',async()=>{failActor=true;try{await assert.rejects(()=>repo.resolveImportHistoryActor({user:signedUser}),{status:503,code:'IMPORT_HISTORY_IDENTITY_UNAVAILABLE'});}finally{failActor=false;}});
test('canonical insert writes sibs_id and uses parameterized values',async()=>{calls.length=0;await repo.createImportHistoryLog(entry,mockConn);assert.match(calls[0].sql,/sibs_id/);assert.doesNotMatch(calls[0].sql,/user_id/);assert.equal(calls[0].params[5],'0042');assert.equal(calls[0].params[3],'test.xlsx');assert.equal(calls[0].params.length,11);});
test('invalid history insert never reaches database',async()=>{calls.length=0;await assert.rejects(()=>repo.createImportHistoryLog({...entry,action:'mapped'}),{status:400});assert.equal(calls.length,0);});
test('date, account, action and escaped search filters use placeholders',()=>{const f=repo.buildHistoryFilters({dateFrom:'2026-12-01',dateTo:'2026-12-10',account:'US VISA',action:'removed',search:'a%b_!'});assert.match(f.where,/sibs_id LIKE \?/);assert.deepEqual(f.params.slice(0,4),['2026-12-01','2026-12-10','US VISA','removed']);assert.equal(f.params[4],'%a!%b!_!!%');assert.equal(repo.buildHistoryFilters({action:'imported'},false).params.length,0);});
test('invalid dates and reversed ranges are rejected',()=>{for(const filters of [{dateFrom:'2026-02-30'},{dateFrom:'x'},{dateFrom:'2026-12-10',dateTo:'2026-12-01'}])assert.throws(()=>repo.buildHistoryFilters(filters),{status:400});});
test('GET listing is read-only, returns global filtered summary, clamped pagination and Manila timestamp',async()=>{calls.length=0;const result=await repo.listImportHistoryLogs({action:'imported',page:99,limit:25});assert.deepEqual(result.summary,{total:2,imported:1,removed:1});assert.deepEqual(result.pagination,{page:1,limit:25,total:1,totalPages:1});assert.equal(result.data[0].sibsId,'0042');assert.equal(result.data[0].timestamp,'2026-12-09T17:00:00.000Z');assert.match(result.data[0].formattedTime,/Dec 10, 2026/);assert.ok(calls.some(c=>c.sql==='START TRANSACTION READ ONLY'));assert.ok(!calls.some(c=>/DELETE|INSERT|UPDATE/.test(c.sql)));assert.ok(calls.some(c=>c.sql==='COMMIT'));});
test('listing errors roll back and release read transaction',async()=>{calls.length=0;failRead=true;try{await assert.rejects(()=>repo.listImportHistoryLogs(),/read failure/);assert.deepEqual(calls.slice(-2).map(c=>c.sql),['ROLLBACK','RELEASE']);}finally{failRead=false;}});
test('WFM cannot clear history and authorized roles can read',()=>{for(let access=0;access<=11;access++){let next=false,r=res();role.requireSuperAdmin({user:{adminAccess:access}},r,()=>next=true);assert.equal(next,access===7);if(access!==7)assert.equal(r.code,403);next=false;r=res();role.requireRole([7,9])({user:{adminAccess:access}},r,()=>next=true);assert.equal(next,[7,9].includes(access));}});
test('clear requires explicit confirmation and a reason, otherwise no delete',async()=>{calls.length=0;const r=res();await controller.clearImportHistory({user:signedUser,body:{reason:'',confirmation:'wrong'}},r);assert.equal(r.code,400);assert.ok(!calls.some(c=>c.sql.includes('DELETE')));});
test('clear deletes only import-history actions and never source records',async()=>{calls.length=0;const r=res();await controller.clearImportHistory({user:signedUser,headers:{},body:{reason:'Test cleanup',confirmation:'CLEAR IMPORT HISTORY'}},r);assert.equal(r.body.success,true);const del=calls.find(c=>c.sql.includes('DELETE FROM'));assert.match(del.sql,/`pms_db`\.`import_history_logs` WHERE action IN/);});
test('legacy local route refuses US Visa and does not accept client actor identity',async()=>{calls.length=0;let r=res();await controller.recordLocalImportHistory({user:signedUser,headers:{},body:{...entry,account:'US VISA'}},r);assert.equal(r.code,400);assert.ok(!calls.some(c=>c.sql.includes('INSERT')));r=res();await controller.recordLocalImportHistory({user:signedUser,headers:{},body:{...entry,account:'YOMDEL',sibsId:'spoof'}},r);assert.equal(r.code,201);assert.equal(calls.find(c=>c.sql.includes('INSERT')).params[5],'0042');});
test('routes use existing admin-only middleware and remove the old unprotected path',()=>{const route=source('../../routes/importHistory.js');assert.match(route,/router\.delete\("\/import-history",authMiddleware,requireSuperAdmin,clearImportHistory\)/);assert.match(route,/router\.get\("\/import-history",authMiddleware,requireRole\(\[7,9\]\)/);assert.doesNotMatch(route,/history-logs/);});
// Execute batch repository's transaction paths with production history insertion and stubbed unrelated services.
const batchSource=source('../usVisa/imports/usVisaImportBatchRepository.js')
 .replace('../../shared/importHistoryRepository.js',repoUrl)
 .replace(/^import \{ unresolvedIssue \}.*?;$/m,'const unresolvedIssue=()=>"1=1";')
 .replace(/^import \{ invalidateEmployeeKpiCache \}.*?;$/m,'const invalidateEmployeeKpiCache=()=>{};')
 .replace(/^import \{emailCaseIdentityHash,reconstructEmailCaseFromSources\}.*?;$/m,'const emailCaseIdentityHash=()=>null;const reconstructEmailCaseFromSources=()=>null;')
 .replace(/^import \{ pmsDb, pmsTables, kronosTables, dbTable, PMS_DB_NAME \}.*?;$/m,config);
const batches=await import(uri(batchSource));
test('completion and import history commit in the same transaction',async()=>{calls.length=0;await batches.markBatchCompleted(7,{totalRows:1},entry);const index=pattern=>calls.findIndex(c=>pattern.test(c.sql));assert.ok(index(/UPDATE .*ImportBatches/)>=0);assert.ok(index(/UPDATE .*ImportBatches/)<index(/INSERT INTO .*import_history_logs/));assert.ok(index(/INSERT INTO .*import_history_logs/)<index(/^COMMIT$/));});
test('completion with warnings also writes history once',async()=>{calls.length=0;await batches.markBatchCompletedWithErrors(7,{totalRows:1},'warnings',entry);assert.equal(calls.filter(c=>c.sql.includes('INSERT INTO')).length,1);assert.ok(calls.some(c=>c.params?.includes('COMPLETED_WITH_ERRORS')));});
test('history failure rolls back final completion',async()=>{calls.length=0;failInsert=true;try{await assert.rejects(()=>batches.markBatchCompleted(7,{totalRows:1},entry),/audit failure/);assert.ok(calls.some(c=>c.sql==='ROLLBACK'));assert.ok(!calls.some(c=>c.sql==='COMMIT'));}finally{failInsert=false;}});
test('deletion writes removal history before commit, not after',async()=>{calls.length=0;assert.equal(await batches.deleteBatchById(7,{historyEntry:{...entry,action:'removed'}}),true);const insert=calls.findIndex(c=>c.sql.includes('INSERT INTO'));assert.ok(insert>calls.findIndex(c=>/DELETE FROM usVisaImportBatches/.test(c.sql)));assert.ok(insert<calls.findIndex(c=>c.sql==='COMMIT'));assert.equal(calls[insert].params[0],'removed');});
test('no affected batch means no removal audit',async()=>{calls.length=0;affectedRows=0;try{assert.equal(await batches.deleteBatchById(7,{historyEntry:{...entry,action:'removed'}}),false);assert.ok(!calls.some(c=>c.sql.includes('INSERT INTO')));}finally{affectedRows=1;}});
test('removal history failure rolls back deletion and releases the lock',async()=>{calls.length=0;failInsert=true;try{await assert.rejects(()=>batches.deleteBatchById(7,{historyEntry:{...entry,action:'removed'}}),/audit failure/);assert.ok(calls.some(c=>c.sql==='ROLLBACK'));assert.ok(!calls.some(c=>c.sql==='COMMIT'));assert.ok(calls.some(c=>c.sql.includes('RELEASE_LOCK')));}finally{failInsert=false;}});

test('a non-importing or missing batch cannot generate a repeated completion event',async()=>{calls.length=0;affectedRows=0;try{await assert.rejects(()=>batches.markBatchCompleted(7,{totalRows:1},entry),/completion was not applied/);const update=calls.find(c=>c.sql.includes('UPDATE'));assert.match(update.sql,/AND status = \?/);assert.equal(update.params.at(-1),'IMPORTING');assert.ok(!calls.some(c=>c.sql.includes('INSERT INTO')));}finally{affectedRows=1;}});

test('legacy logging and administrator clearing do not write if employee verification fails',async()=>{actorRows=[];calls.length=0;try{let r=res();await controller.recordLocalImportHistory({user:signedUser,body:{...entry,account:'YOMDEL'}},r);assert.equal(r.code,403);r=res();await controller.clearImportHistory({user:signedUser,body:{reason:'Test cleanup',confirmation:'CLEAR IMPORT HISTORY'}},r);assert.equal(r.code,403);assert.ok(!calls.some(c=>/INSERT INTO|DELETE FROM/.test(c.sql)));}finally{actorRows=[verifiedActor];}});
