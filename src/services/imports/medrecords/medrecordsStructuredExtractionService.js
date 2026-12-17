import crypto from 'node:crypto';
import { extractAgentActivityRow, extractCallRow } from './medrecordsStructuredExtractor.js';
import { authorizeMedRecordsScope, validateMedRecordsPolicy } from './medrecordsPolicy.js';
import { MedRecordsError } from './medrecordsErrors.js';

export function createMedRecordsStructuredExtractionService({ pool, policy: inputPolicy, ledgerRepo, structuredRepo }) {
  const policy = validateMedRecordsPolicy(inputPolicy);
  const lockName = (scope) =>
    'medrecords:' + crypto.createHash('sha256').update(JSON.stringify([scope.accountId, scope.sourceTenant])).digest('hex').slice(0, 48);

  async function withScopeLock(scope, fn) {
    const conn = await pool.getConnection();
    let originalTimezone;
    let locked = false;
    try {
      const [[state]] = await conn.query('SELECT @@session.time_zone AS timezone');
      originalTimezone = state.timezone;
      await conn.query('SET time_zone = ?', ['+00:00']);
      const [[lockRow]] = await conn.query('SELECT GET_LOCK(?, 10) AS acquired', [lockName(scope)]);
      if (Number(lockRow.acquired) !== 1) throw new MedRecordsError('IMPORT_BUSY', 409);
      locked = true;
      return await fn(conn);
    } finally {
      try {
        if (locked) await conn.query('SELECT RELEASE_LOCK(?) AS released', [lockName(scope)]);
        if (originalTimezone !== undefined) await conn.query('SET time_zone = ?', [originalTimezone]);
        conn.release();
      } catch {
        conn.destroy();
      }
    }
  }

  return {
    async extractScope(inputScope) {
      const scope = authorizeMedRecordsScope(policy, inputScope);

      return withScopeLock(scope, async (conn) => {
        const ledgerEntries = await ledgerRepo.listAllForScope(conn, scope);
        const batches = await structuredRepo.listBatchesForScope(conn, scope);

        const summary = {
          batchesProcessed: 0,
          callsInserted: 0,
          activitiesInserted: 0,
          skippedExisting: 0,
          duplicateSourceRowsFlagged: 0,
          matchedRows: 0,
          unmappedRows: 0,
          ambiguousRows: 0,
          notApplicableRows: 0,
          invalidRows: 0,
        };

        for (const batch of batches) {
          const isCalls = batch.source_type === 'CALLS';
          const existingIds = isCalls
            ? await structuredRepo.listExistingCallRawRowIds(conn, scope, batch.id)
            : await structuredRepo.listExistingActivityRawRowIds(conn, scope, batch.id);

          const seenBatchHashes = new Set();
          const toInsert = [];
          let afterId = 0;

          while (true) {
            const page = await structuredRepo.listRawRowsBatch(conn, scope, batch.id, afterId, 1000);
            if (page.length === 0) break;
            afterId = Number(page[page.length - 1].id);

            for (const rawRow of page) {
              const extracted = isCalls
                ? extractCallRow({ rawRow, scope, ledgerEntries })
                : extractAgentActivityRow({ rawRow, scope, ledgerEntries, seenBatchHashes });

              if (existingIds.has(Number(rawRow.id))) {
                summary.skippedExisting += 1;
                continue;
              }

              if (extracted.is_duplicate_source_row === 1) summary.duplicateSourceRowsFlagged += 1;
              if (extracted.validation_status === 'INVALID') summary.invalidRows += 1;
              if (extracted.mapping_status === 'MATCHED') summary.matchedRows += 1;
              else if (extracted.mapping_status === 'UNMAPPED') summary.unmappedRows += 1;
              else if (extracted.mapping_status === 'AMBIGUOUS') summary.ambiguousRows += 1;
              else if (extracted.mapping_status === 'NOT_APPLICABLE') summary.notApplicableRows += 1;

              toInsert.push(extracted);
            }
          }

          await conn.beginTransaction();
          try {
            if (toInsert.length > 0) {
              if (isCalls) {
                summary.callsInserted += await structuredRepo.insertCalls(conn, toInsert);
              } else {
                summary.activitiesInserted += await structuredRepo.insertAgentActivities(conn, toInsert);
              }
            }

            const finalBatchCount = isCalls
              ? await structuredRepo.countCallsForBatch(conn, scope, batch.id)
              : await structuredRepo.countActivitiesForBatch(conn, scope, batch.id);

            if (finalBatchCount !== Number(batch.expected_row_count)) {
              throw new MedRecordsError('PERSISTED_ROW_COUNT_MISMATCH', 503);
            }

            await structuredRepo.markBatchCompleted(conn, scope, batch.id);
            await conn.commit();
            summary.batchesProcessed += 1;
          } catch (err) {
            await conn.rollback().catch(() => {});
            throw err;
          }
        }

        return summary;
      });
    },
  };
}
