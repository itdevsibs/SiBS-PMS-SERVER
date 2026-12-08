// Dev-only runtime diagnostic. No persistence, routes or cache mutations.
import {readFile} from 'node:fs/promises';
import {createRuntimeEmployeeKpiReportService} from './employeeKpiReportService.js';
import {monthlyPeriod} from './employeeSourceAggregationService.js';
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
    const service=await createRuntimeEmployeeKpiReportService(options);
    process.stdout.write(JSON.stringify(await service.calculate(month),null,2)+'\n');
  }finally{await Promise.all([pmsDb.end(),kronosDb.end(),hrisDb.end()]);}
}
main().catch(e=>{console.error('Phase 7B audit failed:',/^[A-Z0-9_]+$/.test(e.code??e.message)?(e.code??e.message):'REPORT_EXECUTION_FAILED');process.exitCode=1;});
