// Bounded scalar candidates for Employee KPI. These are private cache evidence,
// not approved paid-hour/OT mappings. Keep existing WoW projections unchanged.
export const scheduleDurationCandidatePaths=Object.freeze([
  'gy_sched_breakout','gy_sched_breakin','schedule.gy_sched_breakout','schedule.gy_sched_breakin'
]);
export const trackerDurationCandidatePaths=Object.freeze([
  'gy_tracker_wh','tracker.gy_tracker_wh','gy_tracker_ath','tracker.gy_tracker_ath',
  'gy_tracker_bh','tracker.gy_tracker_bh','gy_tracker_ot','tracker.gy_tracker_ot',
  'worked_hours','total_hours','work_hours','ot_hours','break_hours'
]);
export function captureKpiDurationEvidence(row,requested,candidates){
  return Object.fromEntries([...new Set([...requested,...candidates])].map(p=>{
    const v=p.split('.').reduce((o,k)=>o&&Object.hasOwn(o,k)?o[k]:undefined,row);
    return [p,typeof v==='number'&&Number.isFinite(v)||typeof v==='string'&&v.length<=128?v:null];
  }));
}
