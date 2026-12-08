// Phase 7C. Process-local data cache; never cache HTTP responses or credentials.
import { createHash } from 'node:crypto';
const LAYERS = ['operational', 'workforce', 'report'];
const DEFAULT_TTL = { operational: 30 * 60_000, workforce: 5 * 60_000, report: 5 * 60_000 };
const EVENTS = { IMPORT: ['operational','report'], LEDGER: LAYERS, TASK_ORDER: LAYERS, CONFIGURATION: ['report'], REFRESH: LAYERS };
const error = code => Object.assign(new Error(code), { code });
const canonical = v => Array.isArray(v) ? v.map(canonical) : v !== null && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])) : v;
export const employeeKpiFingerprint = v => createHash('sha256').update(JSON.stringify(canonical(v))).digest('hex');
const formatter = new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Manila',year:'numeric',month:'2-digit',day:'2-digit'});
export function employeeKpiManilaDate(now) {
  const p = Object.fromEntries(formatter.formatToParts(new Date(now)).map(x=>[x.type,x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}
function bound(value, fallback, min, max) {
  const n = Number(value); return Number.isSafeInteger(n) && n>=min && n<=max ? n : fallback;
}
const envTtl = () => Object.fromEntries(LAYERS.map(l=>[l,bound(process.env[`EMPLOYEE_KPI_${l.toUpperCase()}_CACHE_TTL_MS`],DEFAULT_TTL[l],1000,3600_000)]));

export function createEmployeeKpiCache({now=Date.now,ttlMs=envTtl(),maxEntries=8,maxBytes=16*1024*1024,maxPending=2,degradedTtlMs=30_000}={}) {
  if(typeof now!=='function'||!Number.isSafeInteger(maxEntries)||maxEntries<1||!Number.isSafeInteger(maxBytes)||maxBytes<1||!Number.isSafeInteger(maxPending)||maxPending<1||!Number.isSafeInteger(degradedTtlMs)||degradedTtlMs<1||LAYERS.some(l=>!Number.isSafeInteger(ttlMs[l])||ttlMs[l]<1))throw error('INVALID_EMPLOYEE_KPI_CACHE_OPTIONS');
  const ttl={...ttlMs};
  const stores = new Map(LAYERS.map(l=>[l,{completed:new Map(),pending:new Map(),active:0,bytes:0}]));
  function remove(store,key){const entry=store.completed.get(key);if(entry){store.bytes-=entry.bytes;store.completed.delete(key);}}
  function prune(store,time){for(const [key,e] of store.completed)if(e.expiresAt<=time||e.day!==employeeKpiManilaDate(time))remove(store,key);while(store.completed.size>maxEntries||store.bytes>maxBytes)remove(store,store.completed.keys().next().value);}
  function invalidate(event,month){
    if(!Object.hasOwn(EVENTS,event)||month!==undefined&&!/^20\d{2}-(0[1-9]|1[0-2])$/.test(month))throw error('INVALID_EMPLOYEE_KPI_INVALIDATION');
    for(const layer of EVENTS[event]){const store=stores.get(layer);for(const [key,e] of store.completed)if(month===undefined||e.month===month)remove(store,key);for(const [key,e] of store.pending)if(month===undefined||e.month===month)store.pending.delete(key);}
  }
  // Loader returns {data, expiresAt?, degraded?}; expiration can only shorten TTL.
  async function read(layer,{month,day,identity},loader){
    const store=stores.get(layer);
    if(!store||typeof loader!=='function'||typeof identity!=='string'||!/^20\d{2}-(0[1-9]|1[0-2])$/.test(month)||day!==employeeKpiManilaDate(now()))throw error('INVALID_OR_STALE_EMPLOYEE_KPI_CACHE_KEY');
    const key=JSON.stringify([month,day,identity]);const start=now();prune(store,start);
    const result=(entry,status)=>({data:structuredClone(entry.data),status,loadedAt:entry.loadedAt,expiresAt:entry.expiresAt,stored:entry.stored,degraded:entry.degraded,retryRecommended:entry.retryRecommended,buildMs:entry.buildMs});
    const cached=store.completed.get(key);
    if(cached){store.completed.delete(key);store.completed.set(key,cached);return result(cached,'HIT');}
    const pending=store.pending.get(key);if(pending)return result(await pending.promise,'SHARED');
    // Count detached, invalidated work too, so invalidation cannot defeat the bound.
    if(store.active>=maxPending)throw error('EMPLOYEE_KPI_CACHE_BUSY');
    const token={month,day};store.active++;
    const assertCurrent=()=>{if(store.pending.get(key)!==token||employeeKpiManilaDate(now())!==day)throw error('EMPLOYEE_KPI_CACHE_INVALIDATED');};
    token.promise=Promise.resolve().then(()=>{assertCurrent();return loader(assertCurrent);}).then(value=>{
      assertCurrent();
      if(!value||!Object.hasOwn(value,'data')||value.data===undefined)throw error('INVALID_EMPLOYEE_KPI_CACHE_PAYLOAD');
      const end=now(),degraded=value.degraded===true;
      // Stable evidence conflicts remain degraded, but do not cause a transport retry loop.
      const retryRecommended=degraded&&value.retryRecommended!==false;
      const expiresAt=Math.min(start+ttl[layer],value.expiresAt??Infinity,retryRecommended?end+degradedTtlMs:Infinity);
      if(!Number.isFinite(expiresAt))throw error('INVALID_EMPLOYEE_KPI_CACHE_EXPIRY');
      const data=structuredClone(value.data),bytes=Buffer.byteLength(JSON.stringify(data),'utf8');
      const entry={month,day,data,bytes,loadedAt:end,expiresAt,stored:false,degraded,retryRecommended,buildMs:Math.max(0,end-start)};
      if(bytes<=maxBytes&&expiresAt>end){entry.stored=true;store.completed.set(key,entry);store.bytes+=bytes;prune(store,end);}
      return entry;
    }).finally(()=>{store.active--;if(store.pending.get(key)===token)store.pending.delete(key);});
    store.pending.set(key,token);
    return result(await token.promise,'MISS');
  }
  return {read,invalidate,now,stats:()=>Object.fromEntries(LAYERS.map(l=>{const s=stores.get(l);prune(s,now());return [l,{entries:s.completed.size,bytes:s.bytes,pending:s.active}];}))};
}
// Lazy initialization allows existing dotenv startup to finish before reading settings.
let runtimeCache;
const runtime=()=>runtimeCache??=createEmployeeKpiCache({maxEntries:bound(process.env.EMPLOYEE_KPI_CACHE_MAX_ENTRIES,8,1,50),maxBytes:bound(process.env.EMPLOYEE_KPI_CACHE_MAX_BYTES,16*1024*1024,1024,128*1024*1024),maxPending:bound(process.env.EMPLOYEE_KPI_CACHE_MAX_PENDING,2,1,4)});
export const employeeKpiCache = {read:(...args)=>runtime().read(...args),invalidate:(...args)=>runtime().invalidate(...args),stats:()=>runtime().stats(),now:Date.now};
// Only call after source mutation has been committed (or may have partially committed).
export function invalidateEmployeeKpiCache(event,month){employeeKpiCache.invalidate(event,month);}
