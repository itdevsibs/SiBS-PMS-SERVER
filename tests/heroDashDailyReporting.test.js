import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildWfmOccupancyKpiDashboard, buildWfmUtilizationKpiDashboard } from '../src/services/kpi/usVisa/occupancy/occupancyKpiService.js';
import { getOrCreateOccupancyCacheEntry,clearOccupancyCache } from '../src/services/cache/occupancyCacheService.js';
import { getOrCreateUtilizationCacheEntry,clearUtilizationCache } from '../src/services/cache/utilizationCacheService.js';
const base={production_date:'2026-10-01',mapping_status:'MATCHED',employee_uid:'1',task_order_id:'TO4',talking_seconds:600,available_idle_seconds:400};
test('existing WoW formula aggregates eligible HeroDash and FuseCom without duplicating headcount',()=>{
 const result=buildWfmOccupancyKpiDashboard({rows:[{...base,source_system:'FUSECOM'},{...base,source_system:'HERODASH',talking_seconds:200,available_idle_seconds:100}],period:'custom',dateFrom:'2026-10-01',dateTo:'2026-10-01'});
 assert.equal(result.summary.occupancyPct,61.54);assert.equal(result.summary.actualHeadcount,1);assert.equal(result.summary.totalWorkTime,800);assert.equal(result.summary.productiveTime,1300);
});
test('existing utilization uses one shift per employee-day with combined productive time',()=>{
 const result=buildWfmUtilizationKpiDashboard({rows:[{employeeUid:'1',productionDate:'2026-10-01',productiveSeconds:1300,shiftSeconds:2000,utilizationValid:true}],period:'custom',dateFrom:'2026-10-01',dateTo:'2026-10-01'});assert.equal(result.summary.utilizationPct,65);assert.equal(result.summary.utilizationMatchedEmployeeDays,1);
});
for(const [name,get,clear] of [['Occupancy',getOrCreateOccupancyCacheEntry,clearOccupancyCache],['Utilization',getOrCreateUtilizationCacheEntry,clearUtilizationCache]])test(`${name} invalidation detaches stale in-flight calculation without deleting newer pending load`,async()=>{
 clear();let resolveOld,resolveNew;const old=get({key:'date',loader:()=>new Promise(r=>resolveOld=r)});await Promise.resolve();clear();const fresh=get({key:'date',loader:()=>new Promise(r=>resolveNew=r)});await Promise.resolve();resolveOld('old');await old;const shared=get({key:'date',loader:()=>{throw Error('unexpected duplicate load')}});resolveNew('new');assert.equal((await fresh).value,'new');assert.equal((await shared).value,'new');assert.equal((await get({key:'date',loader:()=>{throw Error('unexpected load')}})).value,'new');clear();
});
test('both existing deletion controllers invalidate daily caches after deletion',()=>{for(const file of ['../../../../controllers/usVisa/callKpiController.js','../../../../controllers/usVisa/usVisaImportController.js']){const s=readFileSync(new URL(file,import.meta.url),'utf8');const start=s.indexOf('await deleteBatchById(batch.id');assert.ok(start>=0);assert.match(s.slice(start,s.indexOf("return res.json",start)),/clearOccupancyCache\(\)[\s\S]*clearUtilizationCache\(\)/);}});
