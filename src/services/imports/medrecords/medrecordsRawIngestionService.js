import crypto from 'node:crypto';
import { parseMedRecordsCsv } from './medrecordsCsvParser.js';
import { validateCoverage } from './medrecordsValidation.js';
import { authorizeMedRecordsScope,validateMedRecordsPolicy } from './medrecordsPolicy.js';
import { MedRecordsError,publicMedRecordsError } from './medrecordsErrors.js';
const publicBatch = (row,extra={})=>({batchId:String(row.id),sourceType:row.source_type,filename:row.source_filename,status:row.status,expectedRows:Number(row.expected_row_count),coverageStart:row.coverage_start_at,coverageEnd:row.coverage_end_at,timezoneStatus:row.timezone_status??'UNVERIFIED',rawSaved:row.status==='RAW_SAVED',reportReady:false,structuredProcessingAvailable:false,...extra});
export function createMedRecordsRawIngestionService({pool,policy:inputPolicy,repositories,fileStore,ledgerSyncService}) {
  const policy=validateMedRecordsPolicy(inputPolicy);
  const lockName=scope=>'medrecords:'+crypto.createHash('sha256').update(JSON.stringify([scope.accountId,scope.sourceTenant])).digest('hex').slice(0,48);
  async function lease(scope,lock=false){
    const conn=await pool.getConnection();let originalTimezone,locked=false,dead=false;
    const destroy=()=>{if(!dead){dead=true;conn.destroy();}};
    const close=async()=>{if(dead)return;try{if(locked)await conn.query('SELECT RELEASE_LOCK(?) AS released',[lockName(scope)]);if(originalTimezone!==undefined)await conn.query('SET time_zone = ?',[originalTimezone]);conn.release();}catch{destroy();}};
    try {
      const [[state]]=await conn.query('SELECT @@session.time_zone AS timezone');originalTimezone=state.timezone;
      await conn.query('SET time_zone = ?',['+00:00']);
      if(lock){const [[row]]=await conn.query('SELECT GET_LOCK(?, ?) AS acquired',[lockName(scope),10]);if(Number(row.acquired)!==1)throw new MedRecordsError('IMPORT_BUSY',409);locked=true;}
      return {conn,close,destroy};
    }catch(e){await close();throw e;}
  }
  async function completeExisting(conn,scope,parsed,row,extra){
    const count=await repositories.rawRows.count(conn,scope,row.id);
    if(row.status!=='RAW_SAVED'||count!==parsed.rows.length||Number(row.expected_row_count)!==count)throw new MedRecordsError('ARCHIVE_STATE_CONFLICT',409);
    return publicBatch(row,{rawRows:count,...extra});
  }
  async function reconcile(scope,parsed){
    let l;try{
      l=await lease(scope,true);const row=await repositories.batches.findByHash(l.conn,scope,parsed.sourceType,parsed.fileHash);
      if(!row)throw new MedRecordsError('COMMIT_OUTCOME_UNKNOWN',503);
      return await completeExisting(l.conn,scope,parsed,row,{duplicate:false,reconciled:true});
    }catch{throw new MedRecordsError('COMMIT_OUTCOME_UNKNOWN',503);}finally{await l?.close();}
  }
  async function read(scope,_permission,fn){authorizeMedRecordsScope(policy,scope);let l;try{l=await lease(scope);return await fn(l.conn);}catch(e){throw publicMedRecordsError(e);}finally{await l?.close();}}
  return {
    async archive(input){
      const scope=authorizeMedRecordsScope(policy,input.scope);
      if(typeof input.filename!=='string'||input.filename.length>255||/[\/\\\u0000-\u001f\u007f]/.test(input.filename)||!/^.+\.csv$/i.test(input.filename))throw new MedRecordsError('INVALID_FILE_TYPE');
      validateCoverage(input.coverageStart,input.coverageEnd);
      const parsed=parseMedRecordsCsv(input.buffer,{sourceType:input.sourceType});
      if(parsed.sourceType==='CALLS'&&parsed.rows.some(r=>r.rowJson['Source Tenant']!==scope.sourceTenant))throw new MedRecordsError('SOURCE_TENANT_MISMATCH',403);
      let l,transaction=false,commitAttempted=false;
      try {
        l=await lease(scope,true);
        const existing=await repositories.batches.findByHash(l.conn,scope,parsed.sourceType,parsed.fileHash);
        if(existing){
          const restoredRef=await fileStore.put(scope,input.buffer,parsed.fileHash);
          if(existing.original_file_ref && restoredRef!==existing.original_file_ref)throw new MedRecordsError('ARCHIVE_REFERENCE_CONFLICT',503);
          return await completeExisting(l.conn,scope,parsed,existing,{duplicate:true,reconciled:false});
        }
        const originalFileRef=await fileStore.put(scope,input.buffer,parsed.fileHash);
        await l.conn.beginTransaction();transaction=true;
        const id=await repositories.batches.insert(l.conn,scope,{...parsed,filename:input.filename,originalFileRef,coverageStart:input.coverageStart,coverageEnd:input.coverageEnd,rowCount:parsed.rows.length,sourceTimezone:policy.sourceTimezone,metadata:{encoding:'UTF-8',bom:parsed.hasBom,delimiter:';',headers:parsed.headers,coverageProvenance:'USER_DECLARED_NOT_COMPLETENESS_CERTIFIED',duplicateSourceRows:parsed.duplicateRowCount,blankRecords:parsed.blankRecords}});
        await repositories.rawRows.insertMany(l.conn,scope,id,parsed.rows);
        const stored=await repositories.rawRows.count(l.conn,scope,id);
        if(stored!==parsed.rows.length)throw new MedRecordsError('PERSISTED_ROW_COUNT_MISMATCH',503);
        commitAttempted=true;await l.conn.commit();transaction=false;
        return publicBatch({id,source_type:parsed.sourceType,source_filename:input.filename,status:'RAW_SAVED',expected_row_count:stored,coverage_start_at:input.coverageStart,coverage_end_at:input.coverageEnd,timezone_status:policy.sourceTimezone?'VERIFIED':'UNVERIFIED'},{rawRows:stored,duplicate:false,reconciled:false});
      }catch(e){
        if(commitAttempted){l.destroy();l=null;return await reconcile(scope,parsed);}
        if(transaction){try{await l.conn.rollback();}catch{l.destroy();}}
        throw publicMedRecordsError(e);
      }finally{await l?.close();}
    },
    listBatches(scope,options){return read(scope,'batches',async conn=>(await repositories.batches.list(conn,scope,options)).map(r=>publicBatch(r)));},
    getBatch(scope,id){return read(scope,'batches',async conn=>{const row=await repositories.batches.findById(conn,scope,id);if(!row)throw new MedRecordsError('BATCH_NOT_FOUND',404);return publicBatch(row);});},
    getRawRows(scope,id,options){return read(scope,'raw',async conn=>{if(!await repositories.batches.findById(conn,scope,id))throw new MedRecordsError('BATCH_NOT_FOUND',404);return repositories.rawRows.list(conn,scope,id,options);});},
    listLedger(scope,options){return read(scope,'ledger',conn=>repositories.ledger.list(conn,scope,options));},
    reviewLedgerMapping(scope,id,decision){return read(scope,'ledger',async conn=>{await conn.beginTransaction();try{const row=await repositories.ledger.reviewMapping(conn,scope,id,decision);await conn.commit();return row;}catch(e){await conn.rollback().catch(()=>{});throw e;}});},
    previewLedgerSync(scope){if(!ledgerSyncService)throw new MedRecordsError('KRONOS_UNAVAILABLE',503);return read(scope,'ledger',conn=>ledgerSyncService.previewSync(conn,scope));},
    applyLedgerSync(scope,previewToken){if(!ledgerSyncService)throw new MedRecordsError('KRONOS_UNAVAILABLE',503);return read(scope,'ledger',conn=>ledgerSyncService.applySync(conn,scope,previewToken));},
    getLedgerRoster(scope){if(!ledgerSyncService)throw new MedRecordsError('KRONOS_UNAVAILABLE',503);return read(scope,'ledger',conn=>ledgerSyncService.getRoster(conn,scope));},
  };
}
