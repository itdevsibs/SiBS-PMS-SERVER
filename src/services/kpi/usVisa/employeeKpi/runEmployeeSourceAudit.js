// Development-only CLI. No HTTP route, no write operations or credentials in output.
import { readFile } from 'node:fs/promises';
import { monthlyPeriod, aggregateEmployeeSources } from './employeeSourceAggregationService.js';
import { createEmployeeKpiSourceRepository } from '../../../../repositories/usVisa/employeeKpi/employeeKpiSourceRepository.js';
async function main(){
  const [month, manifestPath]=process.argv.slice(2);
  const period=monthlyPeriod(month);
  if(process.env.NODE_ENV==='production') throw new Error('Phase 2 diagnostic is disabled in production.');
  const config=manifestPath?JSON.parse(await readFile(manifestPath,'utf8')):null;
  const {pmsDb,pmsTables,PMS_DB_NAME,dbTable,kronosDb,hrisDb}=await import('../../../../config/db.js');
  let conn;
  try{
    conn=await pmsDb.getConnection();
    await conn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await conn.query('START TRANSACTION READ ONLY, WITH CONSISTENT SNAPSHOT');
    const repo=createEmployeeKpiSourceRepository(conn,pmsTables,dbTable(PMS_DB_NAME,'us_visa_email_case_versions'));
    const result=config?await aggregateEmployeeSources(repo,{...config,month}):{period,candidateBatches:await repo.candidates(period),note:'Choose reviewed non-overlapping occupancy and performance batch IDs; rerun with manifest.'};
    await conn.rollback();
    process.stdout.write(JSON.stringify(result,null,2)+'\n');
  } finally {if(conn){await conn.rollback();conn.release();}await Promise.all([pmsDb.end(),kronosDb.end(),hrisDb.end()]);}
}
main().catch(error=>{console.error('Phase 2 source audit failed:',error.code||'VALIDATION',error.message);process.exitCode=1;});
