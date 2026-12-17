// External-DB protocol double. Exercises real repository SQL; not a MySQL engine test.
export function createMedRecordsMysqlDouble() {
  const db={batches:[],rows:[],failRaw:false,badCount:false,commitFault:null,connections:[],events:[]};let nextId=1,owner=null;const waiters=[];
  const unlock=c=>{if(owner!==c)return;const next=waiters.shift();owner=next?.c??null;next?.resolve();};
  db.getConnection=async()=>{
    const c={timezone:'+08:00',tx:null,destroyed:false,released:false,
      async query(sql,args=[]) {
        db.events.push(sql.split(/\s+/).slice(0,4).join(' '));
        if(sql==='SELECT @@session.time_zone AS timezone')return [[{timezone:c.timezone}]];
        if(sql==='SET time_zone = ?'){c.timezone=args[0];return [{}];}
        if(sql.includes('GET_LOCK')){if(owner&&owner!==c)await new Promise(resolve=>waiters.push({c,resolve}));else owner=c;return [[{acquired:1}]];}
        if(sql.includes('RELEASE_LOCK')){unlock(c);return [[{released:1}]];}
        const data=c.tx??db;
        if(sql.startsWith('INSERT INTO')&&sql.includes('medrecords_import_batches')){
          const [account_id,source_tenant,source_type,parser_version,source_filename,file_hash,file_size,original_file_ref,coverage_start_at,coverage_end_at,source_metadata_json,expected_row_count,uploaded_by]=args;
          const id=String(nextId++);data.batches.push({id,account_id,source_tenant,source_type,parser_version,source_filename,file_hash,file_size,original_file_ref,coverage_start_at,coverage_end_at,source_metadata_json,expected_row_count,uploaded_by,source_timezone:null,timezone_status:'UNVERIFIED',status:'RAW_SAVED'});return [{insertId:id}];
        }
        if(sql.startsWith('UPDATE')&&sql.includes('medrecords_import_batches')&&sql.includes('source_timezone=?')){
          const [source_timezone,account_id,source_tenant,id]=args;
          const row=data.batches.find(b=>b.account_id===account_id&&b.source_tenant===source_tenant&&b.id===String(id));
          if(!row)return [{affectedRows:0}];
          row.source_timezone=source_timezone;row.timezone_status='VERIFIED';
          return [{affectedRows:1}];
        }
        if(sql.startsWith('INSERT INTO')&&sql.includes('medrecords_raw_import_rows')){
          if(db.failRaw)throw new Error('untrusted DB message must never escape');
          for(const values of args[0]){const [account_id,source_tenant,batch_id,source_row_number,row_json,row_sha256,validation_status,issues_json]=values;
            if(!data.batches.some(b=>b.id===String(batch_id)&&b.account_id===account_id&&b.source_tenant===source_tenant))throw new Error('FK');
            data.rows.push({id:String(nextId++),account_id,source_tenant,batch_id:String(batch_id),source_row_number,row_json,row_sha256,validation_status,issues_json});}
          return [{affectedRows:args[0].length}];
        }
        if(sql.includes('medrecords_import_batches')&&sql.startsWith('SELECT')){
          let rows=data.batches.filter(b=>b.account_id===args[0]&&b.source_tenant===args[1]);
          if(sql.includes('file_hash=?'))rows=rows.filter(b=>b.source_type===args[2]&&Buffer.from(b.file_hash).equals(args[3]));
          else if(sql.includes('AND id=?'))rows=rows.filter(b=>b.id===String(args[2]));
          else if(sql.includes('AND id>?'))rows=rows.filter(b=>BigInt(b.id)>BigInt(args[2])).slice(0,args[3]);
          return [rows.map(r=>({...r}))];
        }
        if(sql.includes('medrecords_raw_import_rows')&&sql.startsWith('SELECT')){
          const rows=data.rows.filter(r=>r.account_id===args[0]&&r.source_tenant===args[1]&&r.batch_id===String(args[2]));
          if(sql.includes('COUNT(*)'))return [[{row_count:Math.max(0,rows.length-(db.badCount?1:0))}]];
          return [rows.filter(r=>BigInt(r.id)>BigInt(args[3])).slice(0,args[4]).map(r=>({...r}))];
        }
        throw new Error('Unexpected SQL in protocol double');
      },
      async beginTransaction(){if(c.tx)throw Error('nested');c.tx=structuredClone({batches:db.batches,rows:db.rows});},
      async commit(){const fault=db.commitFault;db.commitFault=null;if(fault!=='before'){db.batches=c.tx.batches;db.rows=c.tx.rows;c.tx=null;}if(fault)throw new Error('commit acknowledgement lost');},
      async rollback(){c.tx=null;},
      destroy(){c.tx=null;c.destroyed=true;unlock(c);},
      release(){c.released=true;},
    };db.connections.push(c);return c;
  };return db;
}
