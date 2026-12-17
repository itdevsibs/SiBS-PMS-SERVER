import { medRecordsTable,scopeParams } from './medrecordsSql.js';
import { pagination,validateId,validateActor } from '../../services/imports/medrecords/medrecordsValidation.js';
const projection='CAST(id AS CHAR) AS id,source_type,source_filename,parser_version,coverage_start_at,coverage_end_at,source_timezone,timezone_status,expected_row_count,status,created_at,completed_at';
export function createMedRecordsImportBatchRepository({databaseName}) {
  const table=medRecordsTable(databaseName,'medrecords_import_batches');
  return {
    async findByHash(conn,scope,sourceType,hash){const [rows]=await conn.query(`SELECT ${projection},original_file_ref FROM ${table} WHERE account_id=? AND source_tenant=? AND source_type=? AND file_hash=? LIMIT 1`,[...scopeParams(scope),sourceType,Buffer.from(hash,'hex')]);return rows[0]??null;},
    async insert(conn,scope,data){
      const [result]=await conn.query(`INSERT INTO ${table} (account_id,source_tenant,source_type,parser_version,source_filename,file_hash,file_size,original_file_ref,coverage_start_at,coverage_end_at,source_metadata_json,expected_row_count,uploaded_by,status,completed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'RAW_SAVED',CURRENT_TIMESTAMP(6))`,[...scopeParams(scope),data.sourceType,data.parserVersion,data.filename,Buffer.from(data.fileHash,'hex'),data.fileSize,data.originalFileRef,data.coverageStart,data.coverageEnd,JSON.stringify(data.metadata),data.rowCount,validateActor(scope.actorId)]);
      // NULL timezone/default UNVERIFIED is overridden only by explicit verified server metadata below.
      const id=validateId(result.insertId);
      if(data.sourceTimezone)await conn.query(`UPDATE ${table} SET source_timezone=?,timezone_status='VERIFIED' WHERE account_id=? AND source_tenant=? AND id=?`,[data.sourceTimezone,...scopeParams(scope),id]);
      return id;
    },
    async findById(conn,scope,id){const [rows]=await conn.query(`SELECT ${projection} FROM ${table} WHERE account_id=? AND source_tenant=? AND id=? LIMIT 1`,[...scopeParams(scope),validateId(id)]);return rows[0]??null;},
    async list(conn,scope,options){const p=pagination(options);const [rows]=await conn.query(`SELECT ${projection} FROM ${table} WHERE account_id=? AND source_tenant=? AND id>? ORDER BY id LIMIT ?`,[...scopeParams(scope),p.afterId,p.limit]);return rows;},
  };
}
