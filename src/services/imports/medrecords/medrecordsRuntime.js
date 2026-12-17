// Registration is inert when MEDRECORDS_ENABLED is not 'true': no directories, connections, DDL or imports.
import path from 'node:path';
import { pmsDb, PMS_DB_NAME } from '../../../config/db.js';
import { loadMedRecordsConfig } from './medrecordsPolicy.js';
import { createMedRecordsPrivateFileStore } from './medrecordsPrivateFileStore.js';
import { createMedRecordsRawIngestionService } from './medrecordsRawIngestionService.js';
import { createMedRecordsKronosLedgerSyncService } from './medrecordsKronosLedgerSyncService.js';
import { createMedRecordsImportBatchRepository } from '../../../repositories/medrecords/medrecordsImportBatchRepository.js';
import { createMedRecordsRawImportRowRepository } from '../../../repositories/medrecords/medrecordsRawImportRowRepository.js';
import { createMedRecordsEmployeeLedgerRepository } from '../../../repositories/medrecords/medrecordsEmployeeLedgerRepository.js';
import { createMedRecordsKpiRepository } from '../../../repositories/medrecords/medrecordsKpiRepository.js';
import { createMedRecordsActivityRepository } from '../../../repositories/medrecords/medrecordsActivityRepository.js';
import { createMedRecordsConfigRepository } from '../../../repositories/medrecords/medrecordsConfigRepository.js';
import { createMedRecordsConfigService } from '../../medrecords/kpis/medrecordsConfigService.js';
import { createMedRecordsKpiCalculationService } from '../../medrecords/kpis/medrecordsKpiCalculationService.js';
import { createMedRecordsActivityCalculationService } from '../../medrecords/kpis/medrecordsActivityCalculationService.js';
import { createMedRecordsRouter } from '../../../routes/medrecords/medrecordsImports.js';
import { createMedRecordsReportingRouter } from '../../../routes/medrecords/medrecordsReporting.js';
import { createMedRecordsConfigRouter } from '../../../routes/medrecords/medrecordsConfigs.js';

const policy = loadMedRecordsConfig(process.env);
const repositories = {
  batches: createMedRecordsImportBatchRepository({ databaseName: PMS_DB_NAME }),
  rawRows: createMedRecordsRawImportRowRepository({ databaseName: PMS_DB_NAME }),
  ledger: createMedRecordsEmployeeLedgerRepository({ databaseName: PMS_DB_NAME }),
};
const fileStore = createMedRecordsPrivateFileStore({
  root: policy.privateStorageRoot,
  publicRoots: [
    path.resolve(process.env.FILE_UPLOAD_ROOT || path.join(process.cwd(), 'uploads')),
    path.resolve('public'),
    path.resolve('../SiBS-PMS-CLIENT/public'),
  ],
});
const ledgerSyncService = createMedRecordsKronosLedgerSyncService({ ledgerRepo: repositories.ledger });
const service = createMedRecordsRawIngestionService({ pool: pmsDb, policy, repositories, fileStore, ledgerSyncService });

const configService = policy.enabled
  ? createMedRecordsConfigService({
      pool: pmsDb,
      policy,
      configRepo: createMedRecordsConfigRepository({ databaseName: PMS_DB_NAME }),
    })
  : null;
const kpiCalculationService = policy.enabled
  ? createMedRecordsKpiCalculationService({
      pool: pmsDb,
      policy,
      kpiRepo: createMedRecordsKpiRepository({ databaseName: PMS_DB_NAME }),
      configService,
    })
  : null;
const activityCalculationService = policy.enabled
  ? createMedRecordsActivityCalculationService({
      pool: pmsDb,
      policy,
      activityRepo: createMedRecordsActivityRepository({ databaseName: PMS_DB_NAME }),
      configService,
    })
  : null;

const reportingRouter = createMedRecordsReportingRouter({
  policy,
  kpiCalculationService,
  activityCalculationService,
  getRosterOnlyEmployees: async (scope) => {
    try {
      const roster = await service.getLedgerRoster(scope);
      return Array.isArray(roster?.rosterOnlyEmployees) ? roster.rosterOnlyEmployees : [];
    } catch {
      return [];
    }
  },
});

const configRouter = createMedRecordsConfigRouter({
  policy,
  configService,
});

export default createMedRecordsRouter({ policy, service, reportingRouter, configRouter });
