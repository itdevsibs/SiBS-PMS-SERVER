// Never expose database/CSV exception messages or source values to API callers.
export class MedRecordsError extends Error {
  constructor(code, status = 400) {
    super(code === 'INGESTION_DISABLED' ? 'MedRecords ingestion is not enabled.' : 'The MedRecords request could not be completed.');
    this.name = 'MedRecordsError'; this.code = code; this.status = status;
  }
}
export function publicMedRecordsError(error) {
  return error instanceof MedRecordsError ? error : new MedRecordsError('MEDRECORDS_UNAVAILABLE', 503);
}
