import assert from 'node:assert/strict';
import test from 'node:test';
const module=await import('../src/services/imports/medrecords/medrecordsCsvParser.js').catch(e=>{if(e.code==='ERR_MODULE_NOT_FOUND')return {};throw e;});
const headers=['Agent','Agent_Custom_Id','Status','Date','Duration','Interval','Location','Active_Call_Key'];
const csv=(rows,h=headers)=>Buffer.from([h,...rows].map(r=>r.map(v=>'"'+String(v).replaceAll('"','""')+'"').join(';')).join('\r\n'));
function parse(buffer,options){assert.equal(typeof module.parseMedRecordsCsv,'function','MedRecords lossless parser is required');return module.parseMedRecordsCsv(buffer,options);}
test('preserves every original string and empty key through JSON serialization',()=>{
 const values=['  Synthetic Agent  ','','available','2026-01-02 03:04:05','0007','03','','opaque-key'];
 const result=parse(csv([values]),{sourceType:'AGENT_ACTIVITY'});
 assert.equal(result.sourceType,'AGENT_ACTIVITY');assert.equal(result.rows.length,1);assert.equal(result.rows[0].sourceRowNumber,2);
 assert.deepEqual(JSON.parse(JSON.stringify(result.rows[0].rowJson)),Object.fromEntries(headers.map((h,i)=>[h,values[i]])));
 assert.equal(result.rows[0].rowHash.length,64);assert.equal(result.fileHash.length,64);
});
test('BOM, quoted delimiters, escaped quotes and multiline fields preserve logical positions',()=>{
 const a=['Agent; "Synthetic"\ncontinued','','talking','2026-01-02 00:00:00','4','00','','key'];
 const b=['Next','','login','2026-01-02 00:00:04','0','00','',''];
 const r=parse(Buffer.concat([Buffer.from([239,187,191]),csv([a,b]) ]));
 assert.equal(r.rows[0].rowJson.Agent,a[0]);assert.equal(r.rows[1].sourceRowNumber,3);assert.equal(r.hasBom,true);
});
test('retains exact duplicate rows and all-empty full-width records',()=>{
 const a=['Synthetic','','ringing','2026-01-01 00:00:00','9','00','','key'];
 const r=parse(csv([a,a,Array(8).fill('')]));assert.equal(r.rows.length,3);assert.equal(r.rows[0].rowHash,r.rows[1].rowHash);
 assert.equal(Object.keys(r.rows[2].rowJson).length,8);assert.equal(r.duplicateRowCount,1);
});
test('blank physical records are skipped without renumbering later logical records',()=>{
 const r=parse(Buffer.from(headers.join(';')+'\n\nSynthetic;;login;2026-01-01 00:00:00;0;00;;\n'));
 assert.equal(r.rows.length,1);assert.equal(r.rows[0].sourceRowNumber,3);
});
test('wrong source type, missing/unknown/duplicate headers fail safely',()=>{
 const row=['Synthetic','','login','2026-01-01 00:00:00','0','00','',''];
 for(const [buffer,options,code] of [[csv([row]),{sourceType:'CALLS'},'SOURCE_TYPE_MISMATCH'],[csv([row],headers.slice(0,7)),{},'INVALID_HEADERS'],[csv([row],[...headers.slice(0,7),'Agent']),{},'DUPLICATE_HEADERS'],[csv([row],[...headers.slice(0,7),' agent ']),{},'DUPLICATE_HEADERS']])assert.throws(()=>parse(buffer,options),e=>e.code===code&&!e.message.includes('Synthetic'));
});
test('malformed quoting and inconsistent row width reject rather than truncate source cells',()=>{
 assert.throws(()=>parse(Buffer.from(headers.join(';')+'\n"unterminated')),e=>e.code==='MALFORMED_CSV');
 for(const values of [Array(7).fill(''),Array(9).fill('')])assert.throws(()=>parse(csv([values])),e=>e.code==='INVALID_ROW_WIDTH');
});
test('invalid UTF-8, empty files and resource limits are enforced',()=>{
 assert.throws(()=>parse(Buffer.from([0xc3,0x28])),e=>e.code==='INVALID_UTF8');
 assert.throws(()=>parse(Buffer.alloc(0)),e=>e.code==='EMPTY_FILE');
 const b=csv([Array(8).fill('x'),Array(8).fill('y')]);
 assert.throws(()=>parse(b,{maxBytes:5}),e=>e.code==='FILE_TOO_LARGE');
 assert.throws(()=>parse(b,{maxRows:1}),e=>e.code==='TOO_MANY_ROWS');
 assert.throws(()=>parse(b,{maxRecordBytes:3}),e=>e.code==='RECORD_TOO_LARGE');
});
test('blank-line storms are bounded while retaining logical row positions',()=>{
 assert.throws(()=>parse(Buffer.from(headers.join(';')+'\n\n\n\nSynthetic;;login;2026-01-01 00:00:00;0;00;;'),{maxRows:1}),e=>e.code==='TOO_MANY_ROWS');
});
test('quoted empty one-field records are width errors, not ignorable blank lines',()=>{
 assert.throws(()=>parse(Buffer.from(headers.join(';')+'\n""\n')),e=>e.code==='INVALID_ROW_WIDTH');
});
