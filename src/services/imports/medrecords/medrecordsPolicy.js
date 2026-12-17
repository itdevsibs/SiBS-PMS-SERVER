import path from 'node:path';
import { validateScope, validateActor } from './medrecordsValidation.js';
import { MedRecordsError } from './medrecordsErrors.js';

const ARCHIVE_SUBDIR = 'medrecords-raw-archives';

function normalizeDirSegments(value) {
  return String(value || '')
    .trim()
    .replace(/[\\/]+$/, '');
}

function appendIfMissingSegment(basePath, segment, pathImpl) {
  const cleanSegment = String(segment || '').trim().replace(/^[\\/]+|[\\/]+$/g, '');
  if (!cleanSegment) return basePath;
  const normalizedBase = normalizeDirSegments(basePath);
  const parts = normalizedBase.split(/[\\/]+/).filter(Boolean);
  if (parts.length > 0 && parts[parts.length - 1].toLowerCase() === cleanSegment.toLowerCase()) {
    return normalizedBase;
  }
  return pathImpl.join(normalizedBase, cleanSegment);
}

export function resolveMedRecordsStorageRoot(env = process.env, options = {}) {
  const explicitOverride = String(env.MEDRECORDS_PRIVATE_STORAGE_DIR || '').trim();
  if (explicitOverride) {
    if (!path.isAbsolute(explicitOverride)) {
      throw new MedRecordsError('UNSAFE_PRIVATE_STORAGE', 503);
    }
    return {
      mode: 'LOCAL_OVERRIDE',
      targetOs: (options.platform || process.platform) === 'win32' ? 'windows' : 'linux',
      root: path.resolve(explicitOverride),
    };
  }

  const hostOs = (options.platform || process.platform) === 'win32' ? 'windows' : 'linux';
  const forceOs = String(env.SMB_FORCE_OS || 'auto').trim().toLowerCase();
  const allowCrossOs = String(env.SMB_ALLOW_CROSS_OS_FORCE || 'false').trim().toLowerCase() === 'true';

  let targetOs = hostOs;
  if (forceOs && forceOs !== 'auto') {
    if (!['windows', 'linux'].includes(forceOs)) {
      throw new MedRecordsError('UNSAFE_PRIVATE_STORAGE', 503);
    }
    if (forceOs !== hostOs && !allowCrossOs) {
      throw new MedRecordsError('UNSAFE_PRIVATE_STORAGE', 503);
    }
    targetOs = forceOs;
  }

  const pathImpl = targetOs === 'windows' ? path.win32 : path.posix;
  const pmsRootFolder = String(env.SMB_PMS_ROOT_FOLDER || 'SiBS PMS').trim();
  const pmsFilesFolder = String(env.SMB_PMS_FILES_PATH || 'pms-files').trim();

  const uploadDirBase = targetOs === 'windows'
    ? normalizeDirSegments(env.FILE_UPLOAD_DIR_WINDOWS)
    : normalizeDirSegments(env.FILE_UPLOAD_DIR_LINUX);
  const smbServerBase = targetOs === 'windows'
    ? normalizeDirSegments(env.SMB_WINDOWS_SERVER_PATH)
    : normalizeDirSegments(env.SMB_LINUX_SERVER_PATH);

  let pmsRootPath = '';
  if (uploadDirBase) {
    pmsRootPath = appendIfMissingSegment(uploadDirBase, pmsRootFolder, pathImpl);
  } else if (smbServerBase) {
    pmsRootPath = appendIfMissingSegment(smbServerBase, pmsRootFolder, pathImpl);
  } else {
    throw new MedRecordsError('UNSAFE_PRIVATE_STORAGE', 503);
  }

  if (!pathImpl.isAbsolute(pmsRootPath)) {
    throw new MedRecordsError('UNSAFE_PRIVATE_STORAGE', 503);
  }

  const pmsFilesPath = appendIfMissingSegment(pmsRootPath, pmsFilesFolder, pathImpl);
  const archiveRoot = appendIfMissingSegment(pmsFilesPath, ARCHIVE_SUBDIR, pathImpl);

  return {
    mode: 'SMB',
    targetOs,
    smbHost: env.SMB_HOST || null,
    smbShare: env.SMB_SHARE || null,
    root: archiveRoot,
  };
}

export function validateMedRecordsPolicy(input, options = {}) {
  if (input?.enabled !== true) {
    return Object.freeze({ enabled: false });
  }
  try {
    const scope = validateScope(input);
    const storage = input.privateStorageRoot
      ? {
          mode: 'EXPLICIT',
          targetOs: (options.platform || process.platform) === 'win32' ? 'windows' : 'linux',
          root: String(input.privateStorageRoot),
        }
      : resolveMedRecordsStorageRoot(input.env || process.env, options);

    if (!storage.root || (!path.win32.isAbsolute(storage.root) && !path.posix.isAbsolute(storage.root))) {
      throw new Error('storage');
    }

    let sourceTimezone = null;
    if (input.sourceTimezone != null && String(input.sourceTimezone).trim() !== '') {
      new Intl.DateTimeFormat('en', { timeZone: input.sourceTimezone });
      sourceTimezone = String(input.sourceTimezone).trim();
    }

    return Object.freeze({
      ...scope,
      enabled: true,
      privateStorageRoot: storage.root,
      storageMode: storage.mode,
      storageTargetOs: storage.targetOs,
      sourceTimezone,
    });
  } catch {
    throw new MedRecordsError('INGESTION_DISABLED', 503);
  }
}

export function loadMedRecordsConfig(env = process.env, options = {}) {
  if (String(env.MEDRECORDS_ENABLED || '').trim().toLowerCase() !== 'true') {
    return validateMedRecordsPolicy(null, options);
  }
  try {
    const accountId = Number(env.MEDRECORDS_ACCOUNT_ID ?? 68);
    const sourceTenant = String(env.MEDRECORDS_SOURCE_TENANT || 'sibs-medrecords.callcenterstudio.com').trim();
    const sourceTimezone = env.MEDRECORDS_SOURCE_TIMEZONE ? String(env.MEDRECORDS_SOURCE_TIMEZONE).trim() : null;
    return validateMedRecordsPolicy(
      {
        enabled: true,
        accountId,
        sourceTenant,
        sourceTimezone,
        env,
      },
      options,
    );
  } catch {
    return validateMedRecordsPolicy(null, options);
  }
}

export function authorizeMedRecordsScope(policy, scope) {
  if (policy?.enabled !== true) {
    throw new MedRecordsError('INGESTION_DISABLED', 503);
  }
  const validated = validateScope(scope);
  const actor = validateActor(scope?.actorId);
  if (validated.accountId !== policy.accountId || validated.sourceTenant !== policy.sourceTenant) {
    throw new MedRecordsError('ACCOUNT_ACCESS_DENIED', 403);
  }
  return { ...validated, actorId: actor };
}
