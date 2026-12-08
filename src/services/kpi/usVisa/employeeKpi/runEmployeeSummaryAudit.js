// Dev-only offline composition of Phase 2 and Phase 3 JSON artifacts.
import { readFile } from 'node:fs/promises';
import { calculateEmployeeSummary } from './employeeSummaryCalculationService.js';
async function main(){
  if(process.env.NODE_ENV==='production')throw Error('PRODUCTION_DISABLED');
  const [sourcePath,timesheetPath,optionsPath,...rest]=process.argv.slice(2);
  if(!sourcePath||!timesheetPath||rest.length)throw Error('Usage: node runEmployeeSummaryAudit.js phase2.json phase3.json [summary-options.json]');
  const json=async path=>JSON.parse(await readFile(path,'utf8'));
  const sourceReport=await json(sourcePath),timesheetReport=await json(timesheetPath),options=optionsPath?await json(optionsPath):{};
  if(!options||typeof options!=='object'||Array.isArray(options)||Object.keys(options).some(k=>!['config','zeroEvidence'].includes(k)))throw Error('INVALID_SUMMARY_OPTIONS');
  const result=calculateEmployeeSummary({sourceReport,timesheetReport,...options});
  process.stdout.write(JSON.stringify(result,null,2)+'\n');
}
main().catch(e=>{console.error('Phase 4 audit failed:',/^[A-Z0-9_]+$/.test(e.message)?e.message:'INVALID_INPUT_OR_JSON');process.exitCode=1;});
