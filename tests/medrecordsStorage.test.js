import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
const mod=await import('../src/services/imports/medrecords/medrecordsPrivateFileStore.js').catch(e=>{if(e.code==='ERR_MODULE_NOT_FOUND')return {};throw e;});
test('private original files are immutable, scoped and byte-exact without public references',async t=>{
 assert.equal(typeof mod.createMedRecordsPrivateFileStore,'function');
 const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'mr-private-'));t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
 const bytes=Buffer.from('synthetic;"original\r\nbytes"');const hash=crypto.createHash('sha256').update(bytes).digest('hex');
 const store=mod.createMedRecordsPrivateFileStore({root:path.join(tmp,'private'),publicRoots:[path.join(tmp,'uploads')]});
 const scope={accountId:999,sourceTenant:'unit.example.test'};const ref=await store.put(scope,bytes,hash);
 assert.equal(path.isAbsolute(ref),false);assert.deepEqual(await fs.readFile(path.join(tmp,'private',ref)),bytes);assert.equal(await store.put(scope,bytes,hash),ref);
 const other=await store.put({...scope,accountId:998},bytes,hash);assert.notEqual(other,ref);
 await fs.writeFile(path.join(tmp,'private',ref),'corrupt');await assert.rejects(store.put(scope,bytes,hash),e=>e.code==='PRIVATE_FILE_CONFLICT');
});
test('public directories and junction aliases are rejected before source bytes are written',async t=>{
 assert.equal(typeof mod.createMedRecordsPrivateFileStore,'function');const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'mr-public-'));t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
 const pub=path.join(tmp,'uploads');await fs.mkdir(pub);const alias=path.join(tmp,'alias');await fs.symlink(pub,alias,process.platform==='win32'?'junction':'dir');
 const bytes=Buffer.from('synthetic');const hash=crypto.createHash('sha256').update(bytes).digest('hex');
 for(const root of [path.join(pub,'private'),path.join(alias,'private')])await assert.rejects(mod.createMedRecordsPrivateFileStore({root,publicRoots:[pub]}).put({accountId:999,sourceTenant:'unit.example.test'},bytes,hash),e=>e.code==='UNSAFE_PRIVATE_STORAGE');
 assert.deepEqual(await fs.readdir(pub),[]);
});
test('a partial newly-created write is cleaned up so an identical retry can succeed',async t=>{
 const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'mr-write-fault-'));t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
 const bytes=Buffer.from('synthetic original bytes');const hash=crypto.createHash('sha256').update(bytes).digest('hex');
 const store=mod.createMedRecordsPrivateFileStore({root:tmp,publicRoots:[]});const scope={accountId:999,sourceTenant:'unit.example.test'};
 const original=fs.writeFile;
 fs.writeFile=async(target,data,options)=>{await original(target,data.subarray(0,3),options);throw new Error('synthetic disk fault');};
 try{await assert.rejects(store.put(scope,bytes,hash));}finally{fs.writeFile=original;}
 const ref=await store.put(scope,bytes,hash);assert.deepEqual(await fs.readFile(path.join(tmp,ref)),bytes);
});
