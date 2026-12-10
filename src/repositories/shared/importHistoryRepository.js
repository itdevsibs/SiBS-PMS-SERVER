import { pmsDb, pmsTables, kronosDb, kronosTables } from "../../config/db.js";

const actions = new Set(["imported", "removed"]);
const table = pmsTables.importHistoryLogs;
const manila = "Asia/Manila";
const dateFormat = new Intl.DateTimeFormat("en-CA", {timeZone:manila, year:"numeric", month:"2-digit", day:"2-digit"});
const timeFormat = new Intl.DateTimeFormat("en-US", {timeZone:manila, dateStyle:"medium", timeStyle:"short"});
const fail = message => Object.assign(new Error(message), {status:400});
export function normalizeImportAction(value) {
  const action = String(value ?? "").trim().toLowerCase();
  if (!actions.has(action)) throw fail("Only imported and removed activities are supported.");
  return action;
}
// Signed claims identify a user; only the employee table supplies the SIBS ID.
const identityText = value => typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
const identityError = (message, status = 403, code = "IMPORT_HISTORY_IDENTITY_UNVERIFIED") => Object.assign(new Error(message), {status, code});
export async function resolveImportHistoryActor(req) {
  const user = req.user || {};
  const userId = identityText(user.id);
  const signedCode = identityText(user.username);
  const signedEmployeeId = identityText(user.gy_emp_id);
  if (!/^[1-9][0-9]*$/.test(userId) || !signedCode) {
    throw identityError("Your employee identity could not be verified. Please sign in again.");
  }
  let rows;
  try {
    [rows] = await kronosDb.query(`SELECT u.gy_user_id AS user_id, u.gy_user_code AS user_code,
      e.gy_emp_id AS employee_id, e.gy_emp_code AS sibs_id,
      u.gy_full_name AS name, e.gy_emp_email AS email
      FROM ${kronosTables.user} u
      INNER JOIN ${kronosTables.employee} e ON TRIM(e.gy_emp_code) = TRIM(u.gy_user_code)
      WHERE u.gy_user_id = ? LIMIT 2`, [userId]);
  } catch (error) {
    console.warn("Import history employee verification unavailable", {code:error.code});
    throw identityError("Employee identity verification is temporarily unavailable. Please retry before importing or removing data.", 503, "IMPORT_HISTORY_IDENTITY_UNAVAILABLE");
  }
  const row = rows.length === 1 ? rows[0] : null;
  const sibsId = identityText(row?.sibs_id);
  if (!row || !sibsId || sibsId.length > 100 || !identityText(row.employee_id) ||
      identityText(row.user_id) !== userId || identityText(row.user_code) !== signedCode ||
      sibsId !== signedCode || (signedEmployeeId && identityText(row.employee_id) !== signedEmployeeId)) {
    throw identityError("Your employee identity could not be verified against Kronos. Please sign in again or contact an administrator.");
  }
  return {sibsId,userName:row.name || null,userEmail:row.email || null,ipAddress:req.ip || req.socket?.remoteAddress || null,userAgent:String(req.headers?.["user-agent"] || "").slice(0,255) || null};
}
export function buildImportHistoryEntry(action, batch, actor) {
  const a = normalizeImportAction(action);
  const account = "US VISA";
  const rawDataTitle = batch.importProfileName || batch.importProfileCode || "Raw Data";
  const fileName = batch.sourceFilename;
  if (!fileName) throw fail("Import filename is required.");
  return {...actor,action:a,account,rawDataTitle,fileName,message:`${a === "imported" ? "Imported" : "Removed"} ${fileName} ${a === "imported" ? "to" : "from"} ${account} - ${rawDataTitle}.`};
}
export async function createImportHistoryLog(entry, connection = pmsDb) {
  const action=normalizeImportAction(entry.action);
  if (!entry.sibsId) throw fail("SIBS ID is required.");
  if (!entry.account || !entry.fileName || !entry.message) throw fail("Account, filename and activity details are required.");
  // CURRENT_TIMESTAMP is session-safe; log_date is explicitly Manila.
  const parts=Object.fromEntries(dateFormat.formatToParts(new Date()).map(p=>[p.type,p.value]));
  const date=`${parts.year}-${parts.month}-${parts.day}`;
  const [result]=await connection.query(`INSERT INTO ${table} (action,account,raw_data_title,file_name,message,sibs_id,user_name,user_email,ip_address,user_agent,log_date) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [action,entry.account,entry.rawDataTitle || null,entry.fileName,entry.message,entry.sibsId,entry.userName || null,entry.userEmail || null,entry.ipAddress || null,entry.userAgent || null,date]);
  return result.insertId;
}
function parseDate(value) {
  if (!value) return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw fail("Dates must use YYYY-MM-DD.");
  const d=new Date(value+"T00:00:00Z");
  if (!Number.isFinite(d.getTime()) || d.toISOString().slice(0,10)!==value) throw fail("Invalid date.");
  return value;
}
export function buildHistoryFilters(filters={}, includeAction=true) {
  const from=parseDate(filters.dateFrom || filters.date), to=parseDate(filters.dateTo || filters.date);
  if (from && to && from>to) throw fail("Start date must not be after end date.");
  const clauses=["action IN ('imported','removed')"], params=[];
  if (from) {clauses.push("log_date >= ?");params.push(from);}
  if (to) {clauses.push("log_date <= ?");params.push(to);}
  if (filters.account) {clauses.push("account = ?");params.push(String(filters.account));}
  if (filters.action) {const a=normalizeImportAction(filters.action);if(includeAction){clauses.push("action = ?");params.push(a);}}
  if (filters.search) {
    const term=String(filters.search).trim().slice(0,255);
    if(term){const pattern=`%${term.replace(/[!%_]/g, c=>"!"+c)}%`;clauses.push("("+["file_name","raw_data_title","user_name","sibs_id","message"].map(c=>`${c} LIKE ? ESCAPE '!'`).join(" OR ")+")");params.push(...Array(5).fill(pattern));}
  }
  return {where:clauses.join(" AND "),params};
}
function mapLog(row) {
  // Query converts TIMESTAMP to UTC text to avoid driver/session mismatch.
  const date=row.utc_created_at ? new Date(row.utc_created_at.replace(" ","T")+"Z") : null;
  const valid=date && Number.isFinite(date.getTime());
  return {id:row.id,action:row.action,account:row.account,rawDataTitle:row.raw_data_title,fileName:row.file_name,message:row.message,sibsId:row.sibs_id,userName:row.user_name,date:String(row.log_date||"").slice(0,10),timestamp:valid?date.toISOString():null,createdAt:valid?date.toISOString():null,formattedTime:valid?timeFormat.format(date):null};
}
export async function listImportHistoryLogs(filters={}) {
  const {where,params}=buildHistoryFilters(filters);
  const summary=buildHistoryFilters(filters,false);
  const page=Math.max(1,Math.min(1000000,parseInt(filters.page,10)||1));
  const limit=Math.max(1,Math.min(100,parseInt(filters.limit,10)||25));
  const conn=await pmsDb.getConnection();
  try {
    // A single read transaction gives page and counters the same snapshot.
    await conn.query("SET time_zone = '+00:00'");
    await conn.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    await conn.query("START TRANSACTION READ ONLY");
    const [[counts]]=await conn.query(`SELECT COUNT(*) AS total, COALESCE(SUM(action='imported'),0) AS imported, COALESCE(SUM(action='removed'),0) AS removed FROM ${table} WHERE ${summary.where}`,summary.params);
    const total=filters.action ? Number(counts[normalizeImportAction(filters.action)]) : Number(counts.total);
    const totalPages=Math.max(1,Math.ceil(total/limit)), actualPage=Math.min(page,totalPages);
    const [rows]=await conn.query(`SELECT id,action,account,raw_data_title,file_name,message,sibs_id,user_name,log_date,DATE_FORMAT(created_at,'%Y-%m-%d %H:%i:%s') AS utc_created_at FROM ${table} WHERE ${where} ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?`,[...params,limit,(actualPage-1)*limit]);
    const [accounts]=await conn.query(`SELECT DISTINCT account FROM ${table} WHERE action IN ('imported','removed') AND account IS NOT NULL ORDER BY account`);
    await conn.commit();
    return {data:rows.map(mapLog),summary:{total:Number(counts.total),imported:Number(counts.imported),removed:Number(counts.removed)},accounts:accounts.map(r=>r.account),pagination:{page:actualPage,limit,total,totalPages}};
  } catch(error) {await conn.rollback();throw error;} finally {conn.release();}
}
export async function clearImportHistoryLogs() {
  const [result]=await pmsDb.query(`DELETE FROM ${table} WHERE action IN ('imported','removed')`);
  return result.affectedRows;
}
