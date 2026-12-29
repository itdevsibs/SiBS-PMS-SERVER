import test from 'node:test';
import assert from 'node:assert/strict';
import {resolveWorkforceDurations} from '../src/services/kpi/usVisa/employeeKpi/employeeTimesheetDurationResolver.js';
const day='2026-10-01';
const sched=(values={},start='08:00:00',end='17:00:00')=>({schedLogin:start,schedLogout:end,employeeKpiEvidence:{mappedValues:values}});
const resolve=(schedule,attendance,mappings={})=>resolveWorkforceDurations({schedule,attendance,day,mappings});
const breakPair={gy_sched_breakout:'12:00:00',gy_sched_breakin:'13:00:00'};
test('validated schedule break times derive paid hours without assuming fixed breaks',()=>{
  const r=resolve(sched(breakPair));assert.equal(r.span,32400);assert.equal(r.scheduledBreak.seconds,3600);assert.deepEqual(r.scheduled,{seconds:28800,basis:'SPAN_MINUS_SCHEDULE_BREAK_TIMESTAMPS'});
  const half=resolve(sched({gy_sched_breakout:'12:00',gy_sched_breakin:'12:30'}));assert.equal(half.scheduled.seconds,30600);
});
test('overnight schedules use Manila work date and validate breaks crossing midnight',()=>{
  const r=resolve(sched({gy_sched_breakout:'23:30',gy_sched_breakin:'00:30'},'20:00','05:00'));assert.equal(r.scheduled.seconds,28800);
  const next=resolve(sched({'schedule.gy_sched_breakout':'2026-10-02T00:00:00+08:00','schedule.gy_sched_breakin':'2026-10-02T01:00:00+08:00'},'20:00','05:00'));assert.equal(next.scheduled.seconds,28800);
  assert.equal(resolve(sched({gy_sched_breakout:'2026-10-01 00:00:00',gy_sched_breakin:'2026-10-01 01:00:00'},'20:00','05:00')).scheduled.seconds,null);
});
test('missing, equal placeholder, reversed, outside-shift and contradictory break values cannot create paid hours',()=>{
 for(const values of [{},{gy_sched_breakout:'12:00'},{gy_sched_breakout:'00:00',gy_sched_breakin:'00:00'},{gy_sched_breakout:'12:00',gy_sched_breakin:'12:00'},{gy_sched_breakout:'13:00',gy_sched_breakin:'12:00'},{gy_sched_breakout:'07:00',gy_sched_breakin:'08:00'},{gy_sched_breakout:'16:00',gy_sched_breakin:'18:00'},{...breakPair,'schedule.gy_sched_breakin':'14:00'},{gy_sched_breakout:'2026-10-02 12:00:00',gy_sched_breakin:'2026-10-02 13:00:00'}])assert.equal(resolve(sched(values)).scheduled.seconds,null,JSON.stringify(values));
});
test('explicit configured fields take precedence, invalid configured values do not silently fall back',()=>{
 const s=sched({...breakPair,paid:7,breakMins:30});
 assert.equal(resolve(s,null,{scheduledHours:{path:'paid',unit:'hours'}}).scheduled.seconds,25200);
 assert.equal(resolve(s,null,{scheduledBreakHours:{path:'breakMins',unit:'minutes'}}).scheduled.seconds,30600);
 assert.equal(resolve(s,null,{scheduledHours:{path:'missing',unit:'hours'}}).scheduled.seconds,null);
 assert.equal(resolve(s,null,{scheduledBreakHours:{path:'missing',unit:'hours'}}).scheduled.seconds,null);
 assert.equal(resolve(sched({...breakPair,paid:10}),null,{scheduledHours:{path:'paid',unit:'hours'}}).scheduled.seconds,null);
});
test('numeric tracker candidates are observable but not automatically interpreted as paid duration or reference OT',()=>{
 const a={mappedValues:{gy_tracker_wh:'8.25',gy_tracker_bh:'1',gy_tracker_ot:0,gy_tracker_ath:'08:00:00',work_hours:'arbitrary private text',private:'secret'}};
 const r=resolve(sched(breakPair),a);assert.equal(r.actualBreak.seconds,null);assert.equal(r.sourceActual.seconds,null);assert.equal(r.referenceOt.seconds,null);
 assert.deepEqual(r.candidates.attendance.gy_tracker_wh,{format:'NUMERIC_UNIT_UNVERIFIED',value:8.25});assert.equal(r.candidates.attendance.gy_tracker_ot.value,0);assert.equal(r.candidates.attendance.gy_tracker_ath.format,'CLOCK');assert.equal(r.candidates.attendance.work_hours.format,'OTHER_OR_INVALID');assert.ok(!JSON.stringify(r).includes('arbitrary private text'));assert.ok(!JSON.stringify(r).includes('secret'));
 const mapped=resolve(sched(breakPair),a,{sourceActualHours:{path:'gy_tracker_wh',unit:'hours'},breakHours:{path:'gy_tracker_bh',unit:'hours'},referenceOtHours:{path:'gy_tracker_ot',unit:'hours'}});assert.equal(mapped.actualBreak.seconds,3600);assert.equal(mapped.sourceActual.seconds,29700);assert.equal(mapped.referenceOt.seconds,0);
 const absent=resolve(sched(breakPair),null,{referenceOtHours:{path:'gy_tracker_ot',unit:'hours'}});assert.equal(absent.referenceOt.seconds,null);
});
