// Phase 7E: real HTTP transport, fixture-only sources. Actual Express/JWT test
// is explicitly skipped when the source-only archive lacks runtime dependencies.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {createRequire} from 'node:module';
import {randomBytes} from 'node:crypto';
import {createEmployeeKpiHandlers,requireEmployeeKpiAccess,requireEmployeeKpiRefreshAccess} from '../src/controllers/usVisa/employeeKpiController.js';
import {createEmployeeKpiReportService} from '../src/services/kpi/usVisa/employeeKpi/employeeKpiReportService.js';
import {createCachedEmployeeKpiReportService} from '../src/services/kpi/usVisa/employeeKpi/employeeKpiCachedReportService.js';
import {createEmployeeKpiCache} from '../src/services/cache/employeeKpiCacheService.js';
import {runEmployeeKpiHttpAudit,validateHttpAuditOptions} from '../src/services/kpi/usVisa/employeeKpi/runEmployeeKpiHttpAudit.js';

const now=()=>Date.parse('2026-12-02T08:00:00Z');
const prefix='/api/kpis/us-visa/';
const routes=[['GET','employee-summary','summary'],['GET','employee-kpi','kpi'],['GET','employee-kpi/employees/:sibsId','employee'],['GET','employee-kpi/configuration','configuration'],['GET','employee-kpi/data-coverage','coverage'],['POST','employee-kpi/refresh','refresh']];
function fixture({empty=false,failWorkforce=false}={}){
  let snapshots=0,requests=0,qa=.9;
  const row={sibs_id:'990001',task_order_raw:'TO10',organizational_role:'AGENT',role_review_status:'VERIFIED',kronos_membership_status:'CURRENT_US_VISA',kronos_account_id:20,kronos_employee_id:1,kronos_user_status:0,us_visa_join_date:'2026-01-01',us_visa_departure_date:null,kronos_name:'SYNTHETIC_PRIVATE_EMPLOYEE'};
  const repo={populationCandidates:async()=>empty?[]:[row],candidates:async()=>[],roster:async()=>[{employee_uid:row.sibs_id,task_order_raw:'TO10'}],occupancy:async()=>[],performance:async()=>[],activity:async()=>[],documented:async()=>[],emails:async()=>({current:[],observed:[]}),chats:async()=>[],quality:async()=>[{employee_uid:row.sibs_id,batch_id:1,row_count:1,valid_scores:1,score_sum:qa,missing_call_case_id:0}]};
  const reportService=createEmployeeKpiReportService({now:()=>new Date(now()),withSnapshot:async work=>{snapshots++;return work(repo);},request:async()=>{requests++;if(failWorkforce)throw Error('PRIVATE_UPSTREAM_ERROR');return {success:true,data:[],pagination:{currentPage:1,totalPages:0,totalRecords:0}};}});
  const cache=createEmployeeKpiCache({now});
  const service=createCachedEmployeeKpiReportService({reportService,cache});
  const handlers=createEmployeeKpiHandlers({getService:async()=>service,now});
  return {handlers,cache,counts:()=>({snapshots,requests}),changeQa:v=>{qa=v;}};
}
async function listen(t,server){server.listen(0,'127.0.0.1');await once(server,'listening');t.after(async()=>{server.closeAllConnections?.();await new Promise((resolve,reject)=>server.close(e=>e?reject(e):resolve()));});return `http://127.0.0.1:${server.address().port}`;}
// This adapter tests actual controllers and real network transport, NOT JWT
// verification or the complete Express application. The separate test below does JWT.
async function nativeFixture(t,f,{redirect=false}={}){
  return listen(t,createServer(async(req,res)=>{
    res.status=n=>{res.statusCode=n;return res;};res.set=(k,v)=>{res.setHeader(k,v);return res;};res.json=b=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify(b));return res;};
    if(redirect){res.statusCode=302;res.setHeader('Location','http://127.0.0.1:1/');return res.end();}
    const token=req.headers.authorization;
    if(!['Bearer fixture-admin','Bearer fixture-denied'].includes(token))return res.status(401).json({success:false,code:'FIXTURE_AUTH_DENIED'});
    req.user={tokenType:'admin',tokenSource:'bearer',adminAccess:token.endsWith('admin')?9:5};
    const u=new URL(req.url,'http://localhost');req.query={};for(const [k,v] of u.searchParams)req.query[k]=Object.hasOwn(req.query,k)?[req.query[k],v]:v;
    req.params={};req.is=type=>req.headers['content-type']===type;
    const r=routes.find(([method,path])=>method===req.method&&(u.pathname===prefix+path||path.endsWith(':sibsId')&&u.pathname.startsWith(prefix+'employee-kpi/employees/')));
    if(!r)return res.status(404).json({success:false});
    if(r[2]==='employee')req.params.sibsId=decodeURIComponent(u.pathname.split('/').at(-1));
    if(req.method==='POST'){let raw='';for await(const chunk of req)raw+=chunk;try{req.body=JSON.parse(raw);}catch{return res.status(400).json({success:false});}}
    await (r[2]==='refresh'?requireEmployeeKpiRefreshAccess:requireEmployeeKpiAccess)(req,res,()=>f.handlers[r[2]](req,res));
  }));
}
const auditOpts=baseUrl=>({baseUrl,month:'2026-10',token:'fixture-admin',deniedToken:'fixture-denied',timeoutMs:5000,refresh:true});

test('Phase 7E HTTP audit runs all six projections, shares report, refreshes and never emits employee data',async t=>{
  const f=fixture(),url=await nativeFixture(t,f),out=await runEmployeeKpiHttpAudit(auditOpts(url));
  assert.equal(out.status,'PASS',JSON.stringify(out));assert.deepEqual(f.counts(),{snapshots:2,requests:6});
  assert.equal(out.checks.find(c=>c.name==='kpi').cache,'HIT');assert.equal(out.checks.find(c=>c.name==='shared report snapshot').status,'PASS');
  assert.doesNotMatch(JSON.stringify(out),/SYNTHETIC_PRIVATE_EMPLOYEE|990001|fixture-admin|fixture-denied/);
});
test('Phase 7E default audit does not force refresh and missing denied-role token is not a pass',async t=>{
  const f=fixture(),url=await nativeFixture(t,f),out=await runEmployeeKpiHttpAudit({...auditOpts(url),deniedToken:undefined,refresh:false});
  assert.equal(out.status,'PARTIAL');assert.deepEqual(f.counts(),{snapshots:1,requests:3});assert.equal(out.checks.find(c=>c.name==='authorized refresh').status,'NOT_VERIFIED');assert.equal(out.checks.find(c=>c.name==='unauthorized role denied').status,'NOT_VERIFIED');
});
test('Phase 7E no eligible employees and unavailable Kronos remain explicit unverified coverage',async t=>{
  const f=fixture({empty:true}),url=await nativeFixture(t,f),out=await runEmployeeKpiHttpAudit(auditOpts(url));assert.equal(out.status,'PARTIAL');assert.equal(out.checks.find(c=>c.name==='employee detail').status,'NOT_VERIFIED');assert.equal(f.counts().requests,0);
  const g=fixture({failWorkforce:true}),other=await nativeFixture(t,g),degraded=await runEmployeeKpiHttpAudit(auditOpts(other));assert.equal(degraded.status,'PARTIAL');assert.equal(degraded.checks.find(c=>c.name==='workforce retrieval coverage').status,'NOT_VERIFIED');assert.doesNotMatch(JSON.stringify(degraded),/PRIVATE_UPSTREAM_ERROR/);
});
test('Phase 7E refuses remote targets, credentials in URLs, invalid periods and unsafe tokens',()=>{
  for(const baseUrl of ['https://example.org','http://127.0.0.1@evil.test','http://127.0.0.1/api','http://user:secret@localhost','http://localhost/?x=1'])assert.throws(()=>validateHttpAuditOptions({...auditOpts(baseUrl)}),/LOOPBACK_ORIGIN_REQUIRED/);
  for(const opts of [{month:'2026-13'},{token:'bad\nheader'},{timeoutMs:0},{deniedToken:'fixture-admin'}])assert.throws(()=>validateHttpAuditOptions({...auditOpts('http://localhost'),...opts}));
});
test('Phase 7E HTTP audit refuses redirects and stops expensive calls after failed authentication',async t=>{
  const f=fixture(),url=await nativeFixture(t,f,{redirect:true});const out=await runEmployeeKpiHttpAudit(auditOpts(url));assert.equal(out.status,'FAIL');assert.equal(f.counts().snapshots,0);assert.ok(!out.checks.some(c=>c.name==='summary'));
  const normal=await nativeFixture(t,f),bad=await runEmployeeKpiHttpAudit({...auditOpts(normal),token:'not-valid'});assert.equal(bad.status,'FAIL');assert.equal(f.counts().snapshots,0);assert.ok(!bad.checks.some(c=>c.name==='summary'));
});
test('Phase 7E committed-source invalidation simulation recomputes HTTP results without workforce refetch',async t=>{
  const f=fixture(),url=await nativeFixture(t,f),get=async path=>{const r=await fetch(url+prefix+path+'?year=2026&month=10',{headers:{Authorization:'Bearer fixture-admin'}});assert.equal(r.status,200);return r.json();};
  const first=await get('employee-summary');assert.equal(first.data.employees[0].metrics.qaScoreRatio,.9);f.changeQa(.8);const before=await get('employee-summary');assert.equal(before.data.employees[0].metrics.qaScoreRatio,.9);
  f.cache.invalidate('IMPORT');const after=await get('employee-kpi');assert.equal(after.data.employees[0].actuals.qaScoreRatio,.8);assert.equal(after.cache.status,'MISS');assert.deepEqual(f.counts(),{snapshots:2,requests:3});
});
const require=createRequire(import.meta.url);
const missing=['express','jsonwebtoken','cookie-parser'].filter(name=>{try{require.resolve(name);return false;}catch(e){if(e.code!=='MODULE_NOT_FOUND')throw e;return true;}});
test('Phase 7E actual Express and JWT middleware over HTTP with fixture sources',{skip:missing.length?`Source-only environment lacks ${missing.join(', ')}`:false},async t=>{
  const [{default:express},{default:jwt},{default:cookieParser},{createAuthMiddleware}]=await Promise.all([import('express'),import('jsonwebtoken'),import('cookie-parser'),import('../src/middleware/authMiddleware.js')]);
  const oldAdmin=process.env.JWT_ADMIN_SECRET,oldEmployee=process.env.JWT_SECRET;
  process.env.JWT_ADMIN_SECRET=randomBytes(32).toString('hex');process.env.JWT_SECRET=randomBytes(32).toString('hex');
  t.after(()=>{for(const [k,v] of [['JWT_ADMIN_SECRET',oldAdmin],['JWT_SECRET',oldEmployee]]){if(v===undefined)delete process.env[k];else process.env[k]=v;}});
  const auth=createAuthMiddleware({revalidate:async()=>({source:'ASSIGNED_ACCOUNTS'}),verifyIdentity:async()=>({})});
  const make=(role,kind='admin',expiresIn=600)=>jwt.sign({adminAccess:kind==='admin'?role:null,tokenType:kind},kind==='admin'?process.env.JWT_ADMIN_SECRET:process.env.JWT_SECRET,{expiresIn});
  const f=fixture(),app=express();app.use(express.json());app.use(cookieParser());
  for(const [method,path,h] of routes)app[method.toLowerCase()](prefix+path,auth,h==='refresh'?requireEmployeeKpiRefreshAccess:requireEmployeeKpiAccess,f.handlers[h]);
  const url=await listen(t,createServer(app));const wfm=make(9),superAdmin=make(7),denied=make(5),employee=make(9,'employee'),expired=make(9,'admin',-1);
  const out=await runEmployeeKpiHttpAudit({...auditOpts(url),token:wfm,deniedToken:denied});assert.equal(out.status,'PASS',JSON.stringify(out));
  const config=prefix+'employee-kpi/configuration';
  for(const [method,path] of routes){
    const target=url+prefix+path.replace(':sibsId','990001');
    for(const [token,expected] of [[null,401],[denied,403],[employee,403]]){
      const response=await fetch(target,{method,headers:token?{Authorization:`Bearer ${token}`}:{}});
      assert.equal(response.status,expected);await response.arrayBuffer();
    }
  }
  for(const [headers,code] of [[{Cookie:`admin_token=${superAdmin}`},200],[{Authorization:`Bearer ${superAdmin}`},200],[{Cookie:`token=${employee}`},403],[{Authorization:`Bearer ${employee}`},403],[{Authorization:`Bearer ${expired}`},401],[{Cookie:`token=${employee}`,Authorization:`Bearer ${wfm}`},403]]){const r=await fetch(url+config,{headers});assert.equal(r.status,code);await r.arrayBuffer();}
  assert.deepEqual(f.counts(),{snapshots:2,requests:6});
});
