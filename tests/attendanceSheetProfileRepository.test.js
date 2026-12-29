import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, symlink, rm, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { enrichAttendanceSheetProfiles, verifyAttendanceProfileTicket, readAttendanceProfileImage } from '../src/repositories/kronos/attendanceSheetProfileRepository.js';

const user = { id: 10, username: 'TEST-WFM', tokenType: 'admin' };
const opts = { key: 'synthetic-secret', now: 1000000 };
const row = (id, extra = {}) => ({ employeeUid: id, employeeName: 'Synthetic Employee', employeeMappingStatus: 'MATCHED_US_VISA_ROSTER', attendanceState: 'PENDING_LEAVE_APPROVAL', ...extra });
const meta = (id, extra = {}) => ({ sibs_id: id, profile_filename: `${id}_20261208.png`, profile_mime_type: 'image/png', updated_at: '2026-12-08 12:00:00', ...extra });
const result = (data) => ({ scope: { accountName: 'US Visa' }, data, summary: { pendingLeaveApproval: 1 }, performance: { incomplete: false }, pagination: { total: 105, currentPage: 1 } });
const enrich = (r, lookup, extra = {}) => enrichAttendanceSheetProfiles(r, user, { ...opts, lookup, ...extra });
const urlTicket = url => new URL(url, 'http://test.invalid').searchParams.get('ticket');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=', 'base64');

test('100 displayed employees require one metadata lookup; no changes to rows, summary or pagination', async () => {
  const original = result(Array.from({ length: 100 }, (_, i) => row(String(i + 1))));
  let calls = 0;
  const output = await enrich(original, async ids => { calls++; assert.equal(ids.length, 100); return ids.map(id => meta(id)); });
  assert.equal(calls, 1); assert.equal(output.data.length, 100);
  assert.ok(output.data.every(r => r.profileImageUrl));
  assert.equal(original.data[0].profileImageUrl, undefined);
  assert.equal(output.summary, original.summary); assert.equal(output.performance, original.performance); assert.equal(output.pagination, original.pagination);
  assert.equal(output.data[0].attendanceState, 'PENDING_LEAVE_APPROVAL');
});
test('matching uses normalized string ID, not name or internal primary key; preserves leading zeros', async () => {
  const input = result([row('SIB-001'), row('002'), row('003'), row('002')]);
  const output = await enrich(input, async ids => { assert.deepEqual(ids, ['001','002','003']); return [meta('001'), meta('002'), meta('999')]; });
  assert.ok(output.data[0].profileImageUrl.includes('/001?')); assert.ok(output.data[1].profileImageUrl.includes('/002?')); assert.equal(output.data[2].profileImageUrl, null);
});
test('unverified or non-US Visa rows cannot receive image tickets', async () => {
  const output = await enrich(result([row('1', { employeeMappingStatus: 'UNMATCHED' })]), () => assert.fail('unexpected lookup'));
  assert.equal(output.data[0].profileImageUrl, null);
  const foreign = { ...result([row('1')]), scope: { accountName: 'Other' } };
  assert.equal(await enrich(foreign, () => assert.fail('unexpected lookup')), foreign);
});
test('background prefetch and empty page skip metadata access', async () => {
  const input = result([row('1')]);
  assert.equal(await enrich(input, () => assert.fail('unexpected lookup'), { prefetch: true }), input);
  const empty = result([]); assert.equal(await enrich(empty, () => assert.fail('unexpected lookup')), empty);
});
test('missing metadata, null filename, wrong MIME and unsafe filename fall back to initials', async () => {
  const output = await enrich(result(['1','2','3','4','5'].map(id => row(id))), async () => [meta('2', { profile_filename: null }), meta('3', { profile_filename: '../3.png' }), meta('4', { profile_mime_type: 'text/html' }), meta('5', { profile_filename: '5.svg', profile_mime_type: 'image/svg+xml' })]);
  assert.ok(output.data.every(r => r.profileImageUrl === null));
});
test('HRIS error is nonfatal and leaves attendance diagnostics intact', async () => {
  const original = result([row('1')]); const output = await enrich(original, async () => { throw Error('HRIS offline'); });
  assert.equal(output.data[0].profileImageUrl, null); assert.equal(output.performance, original.performance);
});
test('Windows UNC and Linux metadata path values never appear in response', async () => {
  const output = await enrich(result([row('1'), row('2')]), async () => [meta('1', { profile_path: '\\\\server\\secret\\1.png' }), meta('2', { profile_path: '/private/path/2.png' })]);
  for (const r of output.data) { assert.ok(r.profileImageUrl); const ticket = verifyAttendanceProfileTicket(r.employeeUid, urlTicket(r.profileImageUrl), user, opts); assert.equal(ticket.filename, `${r.employeeUid}_20261208.png`); assert.equal(ticket.profile_path, undefined); }
  assert.doesNotMatch(JSON.stringify(output), /private\/path|server.*secret/);
});
test('ticket requires exact ID, authenticated principal, signature and expiry', async () => {
  const output = await enrich(result([row('1')]), async () => [meta('1')]); const ticket = urlTicket(output.data[0].profileImageUrl);
  assert.ok(verifyAttendanceProfileTicket('1', ticket, user, opts));
  for (const [id,t,u,o] of [['2',ticket,user,opts],['1',ticket,null,opts],['1',ticket,{...user,id:11},opts],['1',ticket,{...user,username:'OTHER'},opts],['1',ticket+'x',user,opts],['1',ticket,user,{...opts,key:'other'}],['1',ticket,user,{...opts,now:opts.now+1800000}],['../1',ticket,user,opts]]) assert.equal(verifyAttendanceProfileTicket(id,t,u,o),null);
});
test('new HRIS image version after refresh generates a different ticket', async () => {
  const input = result([row('1')]); const a = await enrich(input, async () => [meta('1')]); const b = await enrich(input, async () => [meta('1',{updated_at:'2026-12-08 13:00:00',profile_filename:'new.png'})]);
  assert.notEqual(a.data[0].profileImageUrl,b.data[0].profileImageUrl); assert.equal(verifyAttendanceProfileTicket('1',urlTicket(b.data[0].profileImageUrl),user,opts).filename,'new.png');
});
test('image root: valid image, missing image, traversal, SVG, invalid bytes, symlink and oversized files', async () => {
  const root = await mkdtemp(path.join(tmpdir(),'pms-profile-test-'));
  try {
    await writeFile(path.join(root,'valid.png'),png); await writeFile(path.join(root,'fake.png'),'<script>'); await symlink(path.join(root,'valid.png'),path.join(root,'link.png')); await writeFile(path.join(root,'huge.png'),png); await truncate(path.join(root,'huge.png'),10*1024*1024+1);
    const image = await readAttendanceProfileImage('valid.png',{root}); assert.equal(image.mime,'image/png'); assert.deepEqual(image.bytes,png);
    for (const name of ['missing.png','../valid.png','..\\valid.png','/etc/passwd','fake.png','link.png','huge.png','test.svg','valid.png:alternate','%2e%2e.png']) assert.equal(await readAttendanceProfileImage(name,{root}),null,name);
    assert.equal(await readAttendanceProfileImage('valid.png',{root:'relative'}),null);
  } finally { await rm(root,{recursive:true,force:true}); }
});
