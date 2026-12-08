// Dev-only CLI. Reads Kronos through the existing authenticated API client.
import { readFile } from 'node:fs/promises';
import { collectEmployeeTimesheets,validateTimesheetManifest } from './employeeTimesheetKronosService.js';
async function main(){
  if(process.env.NODE_ENV==='production')throw Error('PRODUCTION_DISABLED');
  const [month,path]=process.argv.slice(2);if(!month||!path)throw Error('Usage: node runEmployeeTimesheetAudit.js YYYY-MM reviewed-manifest.json');
  const manifest=JSON.parse(await readFile(path,'utf8'));validateTimesheetManifest(manifest,month);
  const dotenv=await import('dotenv');dotenv.config({quiet:true});
  if(process.env.NODE_ENV==='production')throw Error('PRODUCTION_DISABLED');
  if(!process.env.KRONOS_API_KEY||!process.env.KRONOS_API_SECRET)throw Error('KRONOS_CREDENTIALS_NOT_CONFIGURED');
  const {getKronosApiResponse}=await import('../../../kronos/kronosApiClient.js');
  const result=await collectEmployeeTimesheets({month,manifest,request:getKronosApiResponse});
  process.stdout.write(JSON.stringify(result,null,2)+'\n');
}
main().catch(e=>{console.error('Phase 3 audit failed:',e.code&&/^[A-Z0-9_]+$/.test(e.code)?e.code:'VALIDATION_OR_CONFIGURATION_ERROR');process.exitCode=1;});
