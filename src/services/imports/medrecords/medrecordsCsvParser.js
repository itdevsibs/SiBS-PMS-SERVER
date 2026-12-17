import crypto from 'node:crypto';
import { parse } from 'csv-parse/sync';
import { MedRecordsError } from './medrecordsErrors.js';
export const MEDRECORDS_PARSER_VERSION = 'ccs-csv-raw-v1';
export const MEDRECORDS_HEADERS = Object.freeze({
  CALLS: Object.freeze('Call ID|Call Unique ID|Channel|Queued|Answered|Answered By|Assigned|Abandoned|Dequeue|Call Date|Queue Date|Connection Date|Hang Up Date|Wait Duration|Call Duration|Hold|Hold Duration|Service Level|Short Call|Caller ID|Called Number|Call Direction|Queue|Agent|Agent Custom Id|Local Release|Voice Recording|Custom Variables|Source Tenant|ACD Date|ACD First Queue|Last Attendant Step|Tags|Transfer Tenant|Transfer Tenant Agent|Disposition|IVR Elapsed Time|Interval|Wrapup Code|Voicemail|Voicemail Duration|Hangup Cause|Black List|Attendant Overflow|Click2Call|Hunt Group|Click2Connect|Prefix|Gateway|IVR Click2Call|Phone Number|Client Name|Client Email|Whatsapp Call'.split('|')),
  AGENT_ACTIVITY: Object.freeze(['Agent','Agent_Custom_Id','Status','Date','Duration','Interval','Location','Active_Call_Key']),
});
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
export function parseMedRecordsCsv(buffer, options = {}) {
  const maxBytes = options.maxBytes ?? 10 * 1024 * 1024;
  const maxRows = options.maxRows ?? 100000;
  const maxRecordBytes = options.maxRecordBytes ?? 1024 * 1024;
  if (![maxBytes,maxRows,maxRecordBytes].every(n=>Number.isSafeInteger(n)&&n>0)) throw new MedRecordsError('INVALID_RESOURCE_LIMIT');
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new MedRecordsError('EMPTY_FILE');
  if (buffer.length > maxBytes) throw new MedRecordsError('FILE_TOO_LARGE',413);
  if (options.sourceType && !Object.hasOwn(MEDRECORDS_HEADERS,options.sourceType)) throw new MedRecordsError('INVALID_SOURCE_TYPE');
  let text, records, logicalRecords=0, sourceRows=0, blankRecords=0;
  try { text = new TextDecoder('utf-8',{fatal:true}).decode(buffer); } catch { throw new MedRecordsError('INVALID_UTF8'); }
  try {
    records = parse(text,{delimiter:';',bom:true,raw:true,skip_empty_lines:false,relax_column_count:true,relax_quotes:false,max_record_size:maxRecordBytes,
      on_record({record:values,raw}) {
        if (++logicalRecords > maxRows*2+1) throw new MedRecordsError('TOO_MANY_ROWS',413);
        if (logicalRecords>1 && values.length===1 && values[0]==='' && /^(?:\r\n|\r|\n)?$/.test(raw)) { blankRecords++; return null; }
        if (logicalRecords>1 && ++sourceRows>maxRows) throw new MedRecordsError('TOO_MANY_ROWS',413);
        return {values,sourceRowNumber:logicalRecords};
      },
    });
  } catch (e) { if(e instanceof MedRecordsError)throw e; throw new MedRecordsError(e.code==='CSV_MAX_RECORD_SIZE'?'RECORD_TOO_LARGE':'MALFORMED_CSV'); }
  const headers = records.shift()?.values;
  if (!headers?.length) throw new MedRecordsError('EMPTY_FILE');
  const keys = headers.map(h=>h.trim().toLowerCase());
  if (new Set(keys).size !== keys.length) throw new MedRecordsError('DUPLICATE_HEADERS');
  const sourceType = Object.keys(MEDRECORDS_HEADERS).find(type=>headers.length===MEDRECORDS_HEADERS[type].length&&headers.every(h=>MEDRECORDS_HEADERS[type].includes(h)));
  if (!sourceType) throw new MedRecordsError('INVALID_HEADERS');
  if (options.sourceType && options.sourceType !== sourceType) throw new MedRecordsError('SOURCE_TYPE_MISMATCH');
  const rows = [], seen = new Set(); let duplicateRowCount=0;
  for (const {values,sourceRowNumber} of records) {
    if (values.length!==headers.length) throw new MedRecordsError('INVALID_ROW_WIDTH');
    if (rows.length>=maxRows) throw new MedRecordsError('TOO_MANY_ROWS',413);
    const rowJson = Object.fromEntries(headers.map((h,i)=>[h,values[i]]));
    // Array serialization is unambiguous and retains header order and every original string.
    const rowHash=digest(JSON.stringify([headers,values]));
    const duplicate=seen.has(rowHash); if(duplicate)duplicateRowCount++; seen.add(rowHash);
    rows.push({sourceRowNumber,rowJson,rowHash,issues:duplicate?[{code:'IDENTICAL_SOURCE_ROW',severity:'INFO'}]:null});
  }
  if (!rows.length) throw new MedRecordsError('NO_SOURCE_ROWS');
  return {sourceType,headers,rows,duplicateRowCount,blankRecords,fileHash:digest(buffer),fileSize:buffer.length,hasBom:buffer.subarray(0,3).equals(Buffer.from([239,187,191])),parserVersion:MEDRECORDS_PARSER_VERSION};
}
