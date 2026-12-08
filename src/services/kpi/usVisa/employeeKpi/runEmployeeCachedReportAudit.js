// Dev-only. Two reads in one process exercise the cache; output metadata only.
import {readFile} from 'node:fs/promises';
import {monthlyPeriod} from './employeeSourceAggregationService.js';
import {createRuntimeCachedEmployeeKpiReportService} from './employeeKpiCachedReportService.js';
async function main(){
  if(process.env.NODE_ENV==='production')throw Error('PRODUCTION_DISABLED');
  const [month,optionsPath,...rest]=process.argv.slice(2);
  if(!month||rest.length)throw Error('INVALID_ARGUMENTS');
  monthlyPeriod(month);
  const options=optionsPath?JSON.parse((await readFile(optionsPath,'utf8')).replace(/^\uFEFF/,'')):{};
  const dotenv=await import('dotenv');dotenv.config({quiet:true});
  if(process.env.NODE_ENV==='production')throw Error('PRODUCTION_DISABLED');
  if(!process.env.KRONOS_API_KEY||!process.env.KRONOS_API_SECRET)throw Error('KRONOS_CREDENTIALS_NOT_CONFIGURED');
  const {pmsDb,kronosDb,hrisDb}=await import('../../../../config/db.js');
  try{
    const service=await createRuntimeCachedEmployeeKpiReportService(options);
    const inspect=async()=>{const start=Date.now();const {data,cache}=await service.read(month);return {elapsedMs:Date.now()-start,cache,status:data.status,employeeCount:data.summary?.employees.length??0,storage:data.storage,sourceFreshness:data.cacheSourceFreshness,officialPublicationAllowed:data.officialPublicationAllowed};};
    const first=await inspect(),second=await inspect();
    process.stdout.write(JSON.stringify({month,first,second,note:'A HIT requires the first result to fit memory limits and remain within all freshness deadlines.'},null,2)+'\n');
  }finally{await Promise.all([pmsDb.end(),kronosDb.end(),hrisDb.end()]);}
}
main().catch(e=>{console.error('Phase 7C audit failed:',/^[A-Z0-9_]+$/.test(e.code??e.message)?(e.code??e.message):'REPORT_EXECUTION_FAILED');process.exitCode=1;});
