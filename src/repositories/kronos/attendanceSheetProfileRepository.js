// Read-only Attendance Sheet profile enrichment. Never return HRIS filesystem paths.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { open, realpath, lstat } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { attendanceSheetUid } from '../../services/kronos/attendanceSheetSummaryService.js';

const ROUTE = '/api/kronos/attendance-sheet/profile-picture/';
const DEFAULT_ROOT = '/mnt/smb_files/web-dev/SiBS HRIS/profile-picture';
const MAX_BYTES = 10 * 1024 * 1024;
const TTL_MS = 30 * 60 * 1000;
const TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' };
const validId = id => /^[A-Z0-9_-]{1,50}$/.test(id);
const verified = row => row?.employeeMappingStatus === 'MATCHED_US_VISA_ROSTER';
const usVisa = scope => /^US[\s_-]*VISA$/i.test(String(scope?.accountName || '').trim());

function imageType(filename) {
  if (typeof filename !== 'string' || filename.length > 255 || !/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(filename) || filename.includes('..') || !filename.includes('.')) return null;
  const extension = filename.split('.').pop().toLowerCase();
  return Object.hasOwn(TYPES, extension) ? TYPES[extension] : null;
}

function principal(user) {
  if (user?.id == null || !String(user.username ?? '').trim()) return null;
  return JSON.stringify([String(user.id), String(user.username), String(user.tokenType || '')]);
}
const secret = () => process.env.JWT_ADMIN_SECRET || process.env.JWT_SECRET;
function mac(body, key, who) {
  return createHmac('sha256', key).update('pms-attendance-profile-v1\0').update(who).update('\0').update(body).digest();
}
function ticketFor(id, metadata, user, key, now) {
  const who = principal(user);
  const type = imageType(metadata.profile_filename);
  if (!who || !key || !type || (metadata.profile_mime_type && metadata.profile_mime_type !== type)) return null;
  const body = Buffer.from(JSON.stringify({ id, filename: metadata.profile_filename, version: String(metadata.updated_at ?? ''), exp: now + TTL_MS })).toString('base64url');
  return `${ROUTE}${encodeURIComponent(id)}?ticket=${body}.${mac(body, key, who).toString('base64url')}`;
}

// Validate the signed, user-bound capability issued only for a verified roster row.
export function verifyAttendanceProfileTicket(id, ticket, user, { key = secret(), now = Date.now() } = {}) {
  const who = principal(user);
  if (!who || !key || !validId(id) || typeof ticket !== 'string' || ticket.length > 2048) return null;
  const parts = ticket.split('.');
  if (parts.length !== 2 || parts.some(p => !/^[A-Za-z0-9_-]+$/.test(p))) return null;
  const [body, signature] = parts;
  const supplied = Buffer.from(signature, 'base64url');
  const expected = mac(body, key, who);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (data.id !== id || !Number.isSafeInteger(data.exp) || data.exp <= now || data.exp > now + TTL_MS || !imageType(data.filename)) return null;
    return data;
  } catch { return null; }
}

async function loadProfiles(ids) {
  const { hrisDb, hrisTables } = await import('../../config/db.js');
  const [rows] = await hrisDb.query({
    sql: `SELECT sibs_id, profile_filename, profile_mime_type, updated_at FROM ${hrisTables.employeeProfile} WHERE sibs_id IN (${ids.map(() => '?').join(', ')})`,
    timeout: 2000,
  }, ids);
  return rows;
}

// Called at the HTTP boundary, AFTER pagination; do not mutate attendance cache rows.
export async function enrichAttendanceSheetProfiles(result, user, { prefetch = false, lookup = loadProfiles, key = secret(), now = Date.now() } = {}) {
  if (prefetch || !usVisa(result?.scope) || !Array.isArray(result.data) || !result.data.length) return result;
  const ids = [...new Set(result.data.filter(verified).map(row => attendanceSheetUid(row.employeeUid)).filter(validId))];
  const profiles = new Map();
  if (ids.length && key && principal(user)) {
    let timer;
    try {
      // Bound the optional enrichment even if the shared DB pool is busy.
      const rows = await Promise.race([lookup(ids), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Profile lookup timeout')), 2500); })]);
      const wanted = new Set(ids);
      for (const row of rows || []) {
        const id = attendanceSheetUid(row.sibs_id);
        if (wanted.has(id)) profiles.set(id, row);
      }
    } catch { /* Profile data is optional; never change attendance diagnostics. */ }
    finally { clearTimeout(timer); }
  }
  return { ...result, data: result.data.map(row => {
    const id = attendanceSheetUid(row.employeeUid);
    const metadata = verified(row) ? profiles.get(id) : null;
    return { ...row, profileImageUrl: metadata ? ticketFor(id, metadata, user, key, now) : null };
  }) };
}

function matchesMagic(bytes, mime) {
  if (mime === 'image/jpeg') return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (mime === 'image/png') return bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  if (mime === 'image/gif') return ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6));
  if (mime === 'image/webp') return bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  return false;
}

// Ignore profile_path entirely. Both UNC and Linux records share profile_filename;
// the configured root is the only directory the PMS process is allowed to read.
export async function readAttendanceProfileImage(filename, { root = process.env.HRIS_PROFILE_PICTURE_ROOT || DEFAULT_ROOT } = {}) {
  const mime = imageType(filename);
  if (!mime || !path.isAbsolute(root)) return null;
  let file;
  try {
    const directory = await realpath(root);
    const target = path.join(directory, filename);
    if (path.dirname(target) !== directory || (await realpath(target)) !== target || !(await lstat(target)).isFile()) return null;
    file = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    const stat = await file.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > MAX_BYTES) return null;
    // Bounded read, including if the file grows after stat.
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) return null;
      offset += bytesRead;
    }
    return matchesMagic(bytes, mime) ? { bytes, mime } : null;
  } catch { return null; }
  finally { if (file) await file.close().catch(() => {}); }
}
