import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { validateScope } from './medrecordsValidation.js';
import { MedRecordsError } from './medrecordsErrors.js';
function within(root,target) {
  const r=path.relative(root,target);return r===''||(!r.startsWith('..'+path.sep)&&r!=='..'&&!path.isAbsolute(r));
}
async function canonicalCandidate(target) {
  let current=target;const missing=[];
  for (;;) {
    try { return path.join(await fs.realpath(current),...missing); }
    catch(e) { if(e.code!=='ENOENT')throw e;const parent=path.dirname(current);if(parent===current)throw e;missing.unshift(path.basename(current));current=parent; }
  }
}
export function createMedRecordsPrivateFileStore({root,publicRoots=[]}) {
  async function safeRoot() {
    if(typeof root!=='string'||!path.isAbsolute(root))throw new MedRecordsError('UNSAFE_PRIVATE_STORAGE',503);
    const proposed=await canonicalCandidate(root);
    for(const p of publicRoots) {
      const original=path.resolve(p),resolved=await canonicalCandidate(original);
      if(within(original,path.resolve(root))||within(resolved,proposed))throw new MedRecordsError('UNSAFE_PRIVATE_STORAGE',503);
    }
    await fs.mkdir(proposed,{recursive:true,mode:0o700});
    const actual=await fs.realpath(proposed);
    if(actual!==proposed)throw new MedRecordsError('UNSAFE_PRIVATE_STORAGE',503);
    return actual;
  }
  return {
    async put(scope,buffer,fileHash) {
      const s=validateScope(scope);
      if(!Buffer.isBuffer(buffer)||!/^[a-f0-9]{64}$/.test(fileHash)||crypto.createHash('sha256').update(buffer).digest('hex')!==fileHash)throw new MedRecordsError('INVALID_FILE_HASH');
      const base=await safeRoot();
      const namespace=crypto.createHash('sha256').update(JSON.stringify([s.accountId,s.sourceTenant])).digest('hex');
      const directory=path.join(base,namespace);await fs.mkdir(directory,{recursive:true,mode:0o700});
      if(await fs.realpath(directory)!==directory)throw new MedRecordsError('UNSAFE_PRIVATE_STORAGE',503);
      const target=path.join(directory,fileHash+'.csv');
      let created=false;
      try {
        // Reserve exclusively first: failure cleanup may remove only this call's newly-created file.
        const handle=await fs.open(target,'wx',0o600);created=true;
        try { await handle.close();await fs.writeFile(target,buffer,{flag:'r+',mode:0o600}); }
        catch(e) { await handle.close().catch(()=>{});throw e; }
      }
      catch(e) {
        if(created){await fs.unlink(target).catch(()=>{});throw e;}
        if(e.code!=='EEXIST')throw e;
        const stat=await fs.lstat(target);
        if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||!buffer.equals(await fs.readFile(target)))throw new MedRecordsError('PRIVATE_FILE_CONFLICT',503);
      }
      return namespace+'/'+fileHash+'.csv';
    },
  };
}
