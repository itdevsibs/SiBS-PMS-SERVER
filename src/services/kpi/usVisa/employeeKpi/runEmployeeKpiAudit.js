// Development-only offline Phase 5 runner.
import {readFile} from 'node:fs/promises';
import {calculateEmployeeKpi} from './employeeKpiScoringService.js';
async function main(){
  if(process.env.NODE_ENV==='production')throw Error('PRODUCTION_DISABLED');
  const [summaryPath,configPath,...rest]=process.argv.slice(2);
  if(!summaryPath||rest.length)throw Error('INVALID_ARGUMENTS');
  const read=async path=>JSON.parse(await readFile(path,'utf8'));
  const summaryReport=await read(summaryPath),config=configPath?await read(configPath):{};
  process.stdout.write(JSON.stringify(calculateEmployeeKpi({summaryReport,config}),null,2)+'\n');
}
main().catch(e=>{console.error('Phase 5 audit failed:',/^[A-Z0-9_]+$/.test(e.message)?e.message:'INVALID_INPUT_OR_JSON');process.exitCode=1;});
