import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractAgentActivityRow,
  extractCallRow,
  parseOptionalBooleanFlag,
  parseOptionalNonNegativeDecimal,
  parseOptionalNonNegativeInt,
  resolveEmployeeMapping,
} from '../src/services/imports/medrecords/medrecordsStructuredExtractor.js';

const SCOPE = { accountId: 68, sourceTenant: 'sibs-medrecords.callcenterstudio.com', actorId: 'tester' };

const LEDGER = [
  {
    id: '4',
    agent_name_key: 'BEA LUZ REYES',
    kronos_employee_id: 2656,
    sibs_id: '6629',
    effective_from: '2026-01-01',
    effective_to: null,
    mapping_status: 'MATCHED',
  },
  {
    id: '8',
    agent_name_key: 'LORY JEAN ARGENTE',
    kronos_employee_id: 2330,
    sibs_id: '6320',
    effective_from: '2026-01-01',
    effective_to: '2026-02-12',
    mapping_status: 'MATCHED',
  },
];

test('parseOptional helpers preserve NULL for empty values and reject invalid values', () => {
  assert.deepEqual(parseOptionalBooleanFlag(''), { valid: true, value: null });
  assert.deepEqual(parseOptionalBooleanFlag('0'), { valid: true, value: 0 });
  assert.deepEqual(parseOptionalBooleanFlag('1'), { valid: true, value: 1 });
  assert.deepEqual(parseOptionalBooleanFlag('2'), { valid: false, value: null });

  assert.deepEqual(parseOptionalNonNegativeInt(''), { valid: true, value: null });
  assert.deepEqual(parseOptionalNonNegativeInt('3'), { valid: true, value: 3 });
  assert.deepEqual(parseOptionalNonNegativeInt('-1'), { valid: false, value: null });

  assert.deepEqual(parseOptionalNonNegativeDecimal(''), { valid: true, value: null });
  assert.deepEqual(parseOptionalNonNegativeDecimal('12.34567'), { valid: true, value: '12.3456' });
  assert.deepEqual(parseOptionalNonNegativeDecimal('0:00:53'), { valid: true, value: '53' });
  assert.deepEqual(parseOptionalNonNegativeDecimal('1:02:03.5'), { valid: true, value: '3723.5' });
  assert.deepEqual(parseOptionalNonNegativeDecimal('-0.5'), { valid: false, value: null });
});

test('resolveEmployeeMapping enforces temporal windows, blank-agent NOT_APPLICABLE, and ambiguity', () => {
  assert.equal(resolveEmployeeMapping('', '2026-01-15 10:00:00', LEDGER).mappingStatus, 'NOT_APPLICABLE');

  const matched = resolveEmployeeMapping('Lory Jean Argente', '2026-02-11 23:59:59', LEDGER);
  assert.equal(matched.mappingStatus, 'MATCHED');
  assert.equal(matched.employeeMappingId, 8);
  assert.equal(matched.sibsId, '6320');

  const expired = resolveEmployeeMapping('Lory Jean Argente', '2026-02-12 00:00:00', LEDGER);
  assert.equal(expired.mappingStatus, 'UNMAPPED');
  assert.equal(expired.employeeMappingId, null);

  const overlapLedger = [
    ...LEDGER,
    { ...LEDGER[0], id: '99' },
  ];
  assert.equal(resolveEmployeeMapping('Bea Luz Reyes', '2026-01-15 10:00:00', overlapLedger).mappingStatus, 'AMBIGUOUS');
});

test('extractCallRow preserves NULLs, case-sensitive call_id, blank-agent NOT_APPLICABLE, and excludes PII', () => {
  const row = extractCallRow({
    rawRow: {
      id: 4,
      batch_id: 4,
      source_row_number: 2,
      row_sha256: Buffer.alloc(32, 0x11),
      row_json: {
        'Call ID': 'AbC-CaseSensitive-1',
        'Call Unique ID': '',
        'Call Date': '2026-01-01 09:09:08',
        'Queue Date': '',
        'ACD Date': '',
        'Connection Date': '',
        'Hang Up Date': '2026-01-01 09:09:33',
        Interval: '',
        'Call Direction': 'inbound',
        Queue: '',
        'ACD First Queue': '',
        'Last Attendant Step': '05. Welcome',
        Agent: '',
        Queued: '0',
        Answered: '0',
        Assigned: '0',
        Abandoned: '0',
        Dequeue: '0',
        'Short Call': '0',
        'Service Level': '0',
        Voicemail: '',
        'Local Release': '0',
        Hold: '',
        'Wait Duration': '',
        'Call Duration': '',
        'Hold Duration': '',
        'IVR Elapsed Time': '',
        'Voicemail Duration': '',
        Disposition: '',
        'Hangup Cause': '0',
        'Caller ID': '17786896004',
        'Called Number': '17783001874',
        'Client Name': 'Secret Patient',
        'Client Email': 'secret@example.com',
        'Phone Number': '555-0100',
      },
    },
    scope: SCOPE,
    ledgerEntries: LEDGER,
  });

  assert.equal(row.call_id, 'AbC-CaseSensitive-1');
  assert.equal(row.mapping_status, 'NOT_APPLICABLE');
  assert.equal(row.historical_eligibility_status, 'UNVERIFIED');
  assert.equal(row.is_voicemail, null);
  assert.equal(row.hold_count, null);
  assert.equal(row.wait_seconds, null);
  assert.equal(row.is_queued, 0);
  assert.equal(row.validation_status, 'ACCEPTED');
  assert.equal('caller_id' in row, false);
  assert.equal('client_name' in row, false);
});

test('extractAgentActivityRow keeps normalized_category NULL and flags duplicate source rows in-batch', () => {
  const seen = new Set();
  const baseRaw = {
    id: 100,
    batch_id: 5,
    source_row_number: 2,
    row_sha256: Buffer.alloc(32, 0x22),
    row_json: {
      Date: '2026-01-02 09:00:31',
      Agent: 'Bea Luz Reyes',
      Status: 'available',
      Duration: '15.25',
      Interval: '09',
      Active_Call_Key: 'XyZ-Call-Key',
    },
  };

  const first = extractAgentActivityRow({ rawRow: baseRaw, scope: SCOPE, ledgerEntries: LEDGER, seenBatchHashes: seen });
  assert.equal(first.is_duplicate_source_row, 0);
  assert.equal(first.normalized_category, null);
  assert.equal(first.end_at, null);
  assert.equal(first.active_call_key, 'XyZ-Call-Key');
  assert.equal(first.mapping_status, 'MATCHED');
  assert.equal(first.employee_mapping_id, 4);

  const second = extractAgentActivityRow({
    rawRow: { ...baseRaw, id: 101, source_row_number: 3 },
    scope: SCOPE,
    ledgerEntries: LEDGER,
    seenBatchHashes: seen,
  });
  assert.equal(second.is_duplicate_source_row, 1);
  assert.equal(second.validation_status, 'ACCEPTED');
});
