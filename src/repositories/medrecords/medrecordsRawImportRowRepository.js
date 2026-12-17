import { medRecordsTable,scopeParams } from './medrecordsSql.js';
import { pagination,validateId } from '../../services/imports/medrecords/medrecordsValidation.js';
export function createMedRecordsRawImportRowRepository({databaseName}) {
  const table=medRecordsTable(databaseName,'medrecords_raw_import_rows');
  return {
    async insertMany(conn,scope,batchId,rows){
      const s=scopeParams(scope),id=validateId(batchId);
      for(let start=0;start<rows.length;start+=100){const values=rows.slice(start,start+100).map(r=>[...s,id,r.sourceRowNumber,JSON.stringify(r.rowJson),Buffer.from(r.rowHash,'hex'),'PENDING',r.issues?JSON.stringify(r.issues):null]);await conn.query(`INSERT INTO ${table} (account_id,source_tenant,batch_id,source_row_number,row_json,row_sha256,validation_status,issues_json) VALUES ?`,[values]);}
    },
    async count(conn,scope,batchId){const [[row]]=await conn.query(`SELECT COUNT(*) AS row_count FROM ${table} WHERE account_id=? AND source_tenant=? AND batch_id=?`,[...scopeParams(scope),validateId(batchId)]);return Number(row.row_count);},
    async list(conn,scope,batchId,options){const p=pagination(options);const [rows]=await conn.query(`SELECT CAST(id AS CHAR) AS id,CAST(batch_id AS CHAR) AS batch_id,source_row_number,row_json,validation_status,issues_json FROM ${table} WHERE account_id=? AND source_tenant=? AND batch_id=? AND id>? ORDER BY id LIMIT ?`,[...scopeParams(scope),validateId(batchId),p.afterId,p.limit]);return rows.map(r=>({...r,row_json:typeof r.row_json==='string'?JSON.parse(r.row_json):r.row_json,issues_json:typeof r.issues_json==='string'?JSON.parse(r.issues_json):r.issues_json}));},
  };
}
