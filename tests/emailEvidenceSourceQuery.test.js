import test from 'node:test';
import assert from 'node:assert/strict';
import {createEmployeeKpiSourceRepository} from '../src/repositories/usVisa/employeeKpi/employeeKpiSourceRepository.js';

test('email KPI obtains historical accepted source evidence without full-state snapshots',async()=>{
  const executed=[];
  const conn={query:async(sql,args)=>{executed.push({sql,args});return [[]];}};
  const tables=new Proxy({},{get:(_,name)=>String(name)});
  const repo=createEmployeeKpiSourceRepository(conn,tables,'us_visa_email_case_versions');
  const result=await repo.emails({from:'2026-10-01',end:'2026-11-01'});
  assert.deepEqual(result,{current:[],observed:[]});
  assert.equal(executed.length,2);
  const observed=executed[1].sql;
  assert.match(observed,/usVisaRawImportRows/);
  assert.match(observed,/\$\."\(Do Not Modify\) Modified On"/);
  assert.match(observed,/us_visa_email_case_versions/);
  assert.match(observed,/\$\.attribution\.modified_by_sibs_id/);
  assert.match(observed,/mr\.email_version_id=v\.id/);
  assert.doesNotMatch(observed,/v\.previous_state_json/);
  assert.deepEqual(executed[1].args,['2026-10-01','2026-11-01','2026-10-01','2026-11-01']);
});
