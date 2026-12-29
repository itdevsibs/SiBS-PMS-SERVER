import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getLedgerRoleAccess } from '../src/services/masterdata/employeeLedgerRoleAccess.js';

test('Ledger role ceilings apply even without a requested role; explicit higher roles are denied', () => {
  for (const [access, allowed] of [[8,['AGENT']], [5,['AGENT','TEAM_LEADER']], [9,['AGENT','TEAM_LEADER','MANAGER']]]) {
    const user = {adminAccess: access};
    assert.deepEqual(getLedgerRoleAccess(user), {allowedRoles:allowed,denied:false});
    for (const role of ['AGENT','TEAM_LEADER','MANAGER','SENIOR_MANAGER','NEEDS_REVIEW','UNCLASSIFIED']) {
      assert.equal(getLedgerRoleAccess(user,role).denied,!allowed.includes(role));
    }
  }
  assert.equal(getLedgerRoleAccess({role:'wfm'},'SENIOR_MANAGER').denied,true);
  assert.equal(getLedgerRoleAccess({adminAccess:0,role:'tl'},'TEAM_LEADER').denied,true);
  for (const access of [6,7,10,11]) assert.deepEqual(getLedgerRoleAccess({adminAccess:access},'SENIOR_MANAGER'),{allowedRoles:null,denied:false});
});
test('Ledger summary, rows and Task Order metadata reuse parameterized role predicates', () => {
  const source=readFileSync(new URL('../../routes/masterdata.js',import.meta.url),'utf8');
  assert.match(source,/const \{ allowedRoles, denied \} = getLedgerRoleAccess\(req.user, organizationalRole\)/);
  assert.match(source,/if \(denied\) \{\s*return res.status\(403\)/);
  assert.ok(source.indexOf('whereClauses.push(`l.organizational_role IN') < source.indexOf('let countQuery'));
  assert.match(source,/queryParams.push\(\.\.\.allowedRoles\)/);
  assert.match(source,/countQuery \+= ` WHERE \$\{whereClauses.join\(" AND "\)\}`/);
  assert.match(source,/dataQuery \+= ` WHERE \$\{whereClauses.join\(" AND "\)\}`/);
  assert.match(source,/\$\{roleClause\}\s+ORDER BY taskOrder ASC/);
  assert.match(source,/\[\.\.\.\(ids \|\| \[\]\), \.\.\.\(allowedRoles \|\| \[\]\)\]/);
});
