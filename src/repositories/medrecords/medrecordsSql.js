import { MedRecordsError } from '../../services/imports/medrecords/medrecordsErrors.js';
import { validateScope } from '../../services/imports/medrecords/medrecordsValidation.js';
const allowed = new Set([
  'medrecords_import_batches',
  'medrecords_raw_import_rows',
  'medrecords_employee_ledger',
  'medrecords_raw_calls',
  'medrecords_raw_agent_activity',
  'medrecords_reporting_configs',
  'medrecords_reporting_config_audits',
]);
export function medRecordsTable(databaseName, name) {
  if (!/^[A-Za-z0-9_]+$/.test(databaseName) || !allowed.has(name)) throw new MedRecordsError('INVALID_DATABASE_CONFIGURATION',503);
  return '`'+databaseName+'`.`'+name+'`';
}
export function scopeParams(scope) { const s=validateScope(scope); return [s.accountId,s.sourceTenant]; }
