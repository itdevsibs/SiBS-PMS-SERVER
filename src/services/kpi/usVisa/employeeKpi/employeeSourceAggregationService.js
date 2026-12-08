// Phase 2 only: provisional employee source aggregates, not KPI scores.
const SOURCES = ['FUSECOM','FUSENET','HERODASH'];
const OCC_FIELDS = ['answered_sessions','talking_seconds','hold_seconds','after_call_seconds','wrapup_seconds','available_idle_seconds','ringing_seconds','break_seconds','mandatory_training_seconds','in_training_seconds','one_on_one_seconds','team_meeting_seconds'];
const norm = v => String(v ?? '').trim().toUpperCase().replace(/^SIB-\s*/, '');
const number = v => v === null || v === undefined || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null;
const sum = (rows, key) => rows.reduce((n,r)=> n + (number(r[key]) ?? 0),0);
const batchIds = rows => [...new Set(rows.map(r=>String(r.batch_id)))].sort();
const date = v => String(v ?? '').slice(0,10);
export function monthlyPeriod(month) {
  if (!/^20\d{2}-(0[1-9]|1[0-2])$/.test(month ?? '')) throw new Error('Expected reporting month YYYY-MM.');
  const [y,m] = month.split('-').map(Number);
  const end = new Date(Date.UTC(y,m,1)).toISOString().slice(0,10);
  const last = new Date(Date.UTC(y,m,0)).toISOString().slice(0,10);
  return {month,from:`${month}-01`,end,last};
}
// Inclusive employee dates, exclusive SQL upper bound. Keep the selected
// calendar month separate from the actual reporting window.
export function employeeSourceWindow(month,from,to) {
  const p=monthlyPeriod(month);
  const valid=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d+'T00:00:00Z'))&&new Date(d+'T00:00:00Z').toISOString().slice(0,10)===d;
  if(!valid(from)||!valid(to)||from<p.from||to>p.last||from>to)throw Error('INVALID_OPERATIONAL_REPORTING_WINDOW');
  return {month,from,last:to,end:new Date(Date.parse(to+'T00:00:00Z')+86400000).toISOString().slice(0,10)};
}
export function validateBatchIds(ids) {
  if (!Array.isArray(ids) || ids.length>500 || ids.some(id=> !/^[1-9]\d*$/.test(String(id)) || !Number.isSafeInteger(Number(id)))) throw new Error('Provide an explicit array of 0–500 positive batch IDs for each occupancy and performance selection (empty means intentionally unselected).');
  return [...new Set(ids.map(Number))];
}
function complete(rows, key) {
  return rows.length && sum(rows,`${key}_valid`)===sum(rows,'row_count') ? sum(rows,key) : null;
}
function sumComplete(values) { return values.every(v=>v!==null) ? values.reduce((a,b)=>a+b,0) : null; }
function stats(rows, fields) {
  return Object.fromEntries(fields.map(f=>[f,{observedSum:sum(rows,`${f}_valid`)>0?sum(rows,f):null,validRows:sum(rows,`${f}_valid`),completeValue:complete(rows,f)}]));
}
export function validateCoverage(rows, period, {performance=false}={}) {
  const issues=new Set();
  for(const r of rows) {
    const a=date(r.coverage_from), b=date(r.coverage_to);
    if(!a||!b||a>b) issues.add('UNKNOWN_OR_INVALID_PERIOD');
    else if(a<period.from||b>=period.end) issues.add('PARTIAL_PERIOD_NOT_ALLOCATABLE');
    if(performance && r.data_quality_status!=='VALID') issues.add('UNVERIFIED_SKILL_DATA');
    if(!performance && !['AGENT_OCCUPANCY_PERIOD','AGENT_OCCUPANCY_DAY','AGENT_OCCUPANCY_15_MINUTE','AGENT_OCCUPANCY_30_MINUTE'].includes(r.data_grain)) issues.add('UNKNOWN_GRAIN');
  }
  const sorted=[...rows].sort((a,b)=>date(a.coverage_from).localeCompare(date(b.coverage_from)));
  let maxEnd='';
  for(const r of sorted) {
    if(date(r.coverage_from) && date(r.coverage_from)<=maxEnd) issues.add('OVERLAPPING_EMPLOYEE_SOURCE_COVERAGE');
    if(date(r.coverage_to)>maxEnd) maxEnd=date(r.coverage_to);
  }
  return [...issues];
}
// Resolve aggregated canonical groups for one employee and source. Exact daily
// grain alternatives may use the finest group (never combine grains). Other
// overlaps are ambiguous: withhold all affected groups, retain disjoint days.
export function resolveObservedCoverage(rows,period,{performance=false}={}) {
  const accepted=[], rejected=[], issues=new Set();
  for(const r of rows){
    const problems=validateCoverage([r],period,{performance});
    const a=date(r.coverage_from),b=date(r.coverage_to);
    const validDate=d=>/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d+'T00:00:00Z'))&&new Date(d+'T00:00:00Z').toISOString().slice(0,10)===d;
    if(!validDate(a)||!validDate(b))problems.push('UNKNOWN_OR_INVALID_PERIOD');
    if(problems.length){problems.forEach(x=>issues.add(x));rejected.push(r);}else accepted.push(r);
  }
  const rank={AGENT_OCCUPANCY_15_MINUTE:3,AGENT_OCCUPANCY_30_MINUTE:2,AGENT_OCCUPANCY_DAY:1};
  const daily=new Map(), discarded=new Set();
  if(!performance)for(const r of accepted){const d=date(r.coverage_from);if(d===date(r.coverage_to)&&rank[r.data_grain]){if(!daily.has(d))daily.set(d,[]);daily.get(d).push(r);}}
  for(const group of daily.values()){
    // Only prefer alternate grains within the same batch and task order. A
    // different upload may be a correction rather than an equivalent grain.
    if(new Set(group.map(r=>String(r.batch_id))).size!==1||new Set(group.map(r=>String(r.task_order_id))).size!==1)continue;
    const best=Math.max(...group.map(r=>rank[r.data_grain]));
    if(group.filter(r=>rank[r.data_grain]===best).length!==1)continue;
    for(const r of group)if(rank[r.data_grain]<best)discarded.add(r);
  }
  const sorted=accepted.filter(r=>!discarded.has(r)).sort((a,b)=>date(a.coverage_from).localeCompare(date(b.coverage_from)));
  const conflict=new Set();
  // Sorted interval sweep marks both ends of all overlaps, including nested
  // groups; inclusive date bounds, identical result without quadratic scans.
  let furthest=null;
  for(const r of sorted){if(furthest&&date(r.coverage_from)<=date(furthest.coverage_to)){conflict.add(furthest);conflict.add(r);}if(!furthest||date(r.coverage_to)>date(furthest.coverage_to))furthest=r;}
  if(conflict.size)issues.add('OVERLAPPING_EMPLOYEE_SOURCE_COVERAGE');
  rejected.push(...conflict);
  return {rows:sorted.filter(r=>!conflict.has(r)),issues:[...issues],excludedGroups:rejected.length,excludedRows:sum(rejected,'row_count'),supersededGrainGroups:discarded.size,supersededGrainRows:sum([...discarded],'row_count')};
}
function occupancy(rows,period,source,partial=false) {
  const resolution=partial?resolveObservedCoverage(rows,period):null;
  const used=resolution?.rows??rows, issues=resolution?.issues??validateCoverage(rows,period);
  const s=stats(used,OCC_FIELDS), v=k=>partial?s[k].observedSum:s[k].completeValue;
  const shrink=source==='FUSECOM'?['break_seconds','mandatory_training_seconds','in_training_seconds','one_on_one_seconds','team_meeting_seconds']:['break_seconds','one_on_one_seconds'];
  const invalid=(!partial&&issues.length)||!used.length;
  const incomplete=partial&&(issues.length||OCC_FIELDS.some(k=>s[k].validRows>0&&s[k].validRows<sum(used,'row_count')));
  return {status:!rows.length?'NO_ROWS':invalid?'AMBIGUOUS_COVERAGE':incomplete?'INCOMPLETE':'OBSERVED',issues,batchIds:batchIds(used),coverage:used.map(r=>({batchId:String(r.batch_id),from:r.coverage_from,to:r.coverage_to,grain:r.data_grain,taskOrder:r.task_order_id,rowCount:Number(r.row_count)})),fields:s,...(resolution?{coverageResolution:{excludedGroups:resolution.excludedGroups,excludedRows:resolution.excludedRows,supersededGrainGroups:resolution.supersededGrainGroups,supersededGrainRows:resolution.supersededGrainRows}}:{}),
    handledCalls:invalid?null:v('answered_sessions'),
    handlingSeconds:source==='HERODASH'||invalid?null:sumComplete(['talking_seconds','hold_seconds','after_call_seconds','wrapup_seconds'].map(v)),
    idleSeconds:source==='HERODASH'||invalid?null:v('available_idle_seconds'),
    ringingSeconds:invalid?null:v('ringing_seconds'),
    shrinkageSeconds:source==='HERODASH'||invalid?null:sumComplete(shrink.map(v))};
}
function performance(rows,period,partial=false) {
  const resolution=partial?resolveObservedCoverage(rows,period,{performance:true}):null;
  const used=resolution?.rows??rows,issues=resolution?.issues??validateCoverage(rows,period,{performance:true}), fields=stats(used,['answered_calls','total_handling_seconds']);
  const invalid=(!partial&&issues.length)||!used.length;
  const incomplete=partial&&(issues.length||Object.values(fields).some(f=>f.validRows<sum(used,'row_count')));
  return {status:!rows.length?'NO_ROWS':invalid?'AMBIGUOUS_COVERAGE':incomplete?'INCOMPLETE':'OBSERVED',issues,batchIds:batchIds(used),coverage:used.map(r=>({batchId:String(r.batch_id),from:r.coverage_from,to:r.coverage_to,grain:r.data_grain,quality:r.data_quality_status,rowCount:Number(r.row_count)})),fields,...(resolution?{coverageResolution:{excludedGroups:resolution.excludedGroups,excludedRows:resolution.excludedRows}}:{}),handlingSeconds:invalid?null:partial?fields.total_handling_seconds.observedSum:complete(used,'total_handling_seconds'),answeredCalls:invalid?null:partial?fields.answered_calls.observedSum:complete(used,'answered_calls')};
}
// WFM sums reported state durations by source production date. A missing
// timezone does not invalidate elapsed duration, but cannot prove date alignment.
// Never count session envelopes or system events as state time.
export function aggregateHeroDashActivity(rows,period,{partial=false}={}) {
  const labels={available:'available',ontask:'onTask',biobreak:'bioBreak',training:'training',offline:'offline',meal:'meal'};
  const key=r=>String(r.status_raw??'').trim().toLowerCase().replace(/[\s_-]/g,'');
  const issues=new Set(), reasons={}, qualityCounts={}, candidates=[], rejected=new Set(), batches=new Set();
  const states=rows.filter(r=>r.interval_role==='STATE_INTERVAL');
  const reject=(r,reason)=>{rejected.add(r);issues.add(reason);reasons[reason]=(reasons[reason]??0)+1;};
  for(const r of states){
    const rawQuality=String(r.data_quality_status??'UNKNOWN');
    const quality=['VALID','TIMEZONE_UNVERIFIED','INCOMPLETE','DURATION_MISMATCH','LEGACY_UNVERIFIED'].includes(rawQuality)?rawQuality:'OTHER';
    qualityCounts[quality]=(qualityCounts[quality]??0)+1;
    const d=date(r.production_date), start=timestamp(r.start_at), end=timestamp(r.end_at), duration=number(r.duration_seconds);
    const validDay=/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d+'T00:00:00Z'))&&new Date(d+'T00:00:00Z').toISOString().slice(0,10)===d;
    if(!validDay||d<period.from||d>=period.end){reject(r,'ACTIVITY_DATE_UNVERIFIED');continue;}
    if(!['VALID','TIMEZONE_UNVERIFIED'].includes(quality)||(!partial&&quality!=='VALID')){reject(r,'ACTIVITY_QUALITY_REJECTED');continue;}
    if(!Number.isFinite(start)||!Number.isFinite(end)||end<start||duration===null||duration<0||Math.abs(end-start-duration)>1||(end===start&&duration!==0)){reject(r,'ACTIVITY_INTERVAL_INVALID');continue;}
    if(!Object.hasOwn(labels,key(r))){reject(r,'ACTIVITY_STATUS_UNRECOGNIZED');continue;}
    if(quality==='TIMEZONE_UNVERIFIED'||r.source_timezone!=='Asia/Manila')issues.add('ACTIVITY_TIMEZONE_UNVERIFIED');
    // Existing importer warns at >=10,000 export rows. Preserve valid observed
    // durations, but do not claim that the potentially limited export is complete.
    if(Number(r.batch_total_rows)>=10000){issues.add('ACTIVITY_EXPORT_POSSIBLY_TRUNCATED');batches.add(String(r.batch_id));}
    candidates.push({r,d,start,end,duration,quality,key:key(r)});
  }
  // Sweep once: mark both sides of every overlapping positive interval,
  // including overlap between different statuses or uploads. Adjacent states
  // and genuine zero-duration states do not overlap. Keep disjoint intervals.
  const sorted=candidates.sort((a,b)=>a.start-b.start||a.end-b.end);
  let furthest=null;
  for(const item of sorted){
    if(item.end===item.start)continue;
    if(furthest&&item.start<furthest.end){
      if(!rejected.has(furthest.r))reject(furthest.r,'ACTIVITY_INTERVAL_OVERLAP');
      if(!rejected.has(item.r))reject(item.r,'ACTIVITY_INTERVAL_OVERLAP');
    }
    if(!furthest||item.end>furthest.end)furthest=item;
  }
  const used=sorted.filter(x=>!rejected.has(x.r));
  const totals=new Map();
  for(const x of used){const t=totals.get(x.key)??{seconds:0,rows:0,qualityFlags:new Set()};t.seconds+=x.duration;t.rows++;if(x.quality!=='VALID')t.qualityFlags.add(x.quality);totals.set(x.key,t);}
  const get=label=>{const t=totals.get(label);return t?{seconds:t.seconds,rows:t.rows,qualityFlags:[...t.qualityFlags]}:{seconds:null,rows:0,qualityFlags:[]};};
  const dates=new Map();
  for(const x of used){const entry=dates.get(x.d)??{from:x.d,to:x.d,rowCount:0};entry.rowCount++;dates.set(x.d,entry);}
  return {status:!states.length?'NO_ROWS':issues.size?'INCOMPLETE':'OBSERVED',issues:[...issues],batchIds:batchIds(used.map(x=>x.r)),coverage:[...dates.values()].sort((a,b)=>a.from.localeCompare(b.from)),dateBasis:'SOURCE_PRODUCTION_DATE',qualityCounts,exclusionReasons:reasons,possibleTruncationBatchIds:[...batches].sort(),available:get('available'),onTask:get('ontask'),bioBreak:get('biobreak'),training:get('training'),stateRows:used.length,excludedInvalidStateRows:rejected.size,excludedNonStateRows:rows.length-states.length};
}
function documented(rows) {
  const eligible=sum(rows,'eligible_calls'),seconds=sum(rows,'handling_seconds');
  return {status:rows.length?'OBSERVED':'NO_ROWS',batchIds:batchIds(rows),rows:sum(rows,'row_count'),eligibleCalls:rows.length?eligible:null,handlingSeconds:eligible?seconds:null,ahtSeconds:eligible?seconds/eligible:null,dateBases:[...new Set(rows.map(r=>r.source_date_basis))],byDateBasis:Object.fromEntries([...new Set(rows.map(r=>r.source_date_basis))].map(basis=>{const group=rows.filter(r=>r.source_date_basis===basis),n=sum(group,'eligible_calls'),s=sum(group,'handling_seconds');return [String(basis),{eligibleCalls:n,handlingSeconds:n?s:null,ahtSeconds:n?s/n:null}];})),distinctCrmIdsWithinGroups:sum(rows,'distinct_crm_ids'),issues:rows.some(r=>Number(r.distinct_crm_ids)!==Number(r.eligible_calls))?['CRM_ID_COUNT_DIFFERS']:[]};
}
function quality(rows) {
  const valid=sum(rows,'valid_scores'), total=sum(rows,'row_count');
  return {status:!total?'NO_ROWS':valid!==total?'INCOMPLETE':'OBSERVED',batchIds:batchIds(rows),auditCount:total||null,validScores:valid,averageScore:valid?sum(rows,'score_sum')/valid:null,missingCallCaseIds:sum(rows,'missing_call_case_id'),dateBasis:'TRANSACTION_DATE'};
}
function timestamp(v) {
  // Treat normalized source wall-clock values consistently, without host TZ conversion.
  const text=String(v??'').replace(' ','T');
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(text)?Date.parse(text+'Z')/1000:NaN;
}
const bound=(a,x,inclusive)=>{let lo=0,hi=a.length;while(lo<hi){const mid=(lo+hi)>>1;if(a[mid]<x||(inclusive&&a[mid]===x))lo=mid+1;else hi=mid;}return lo;};
export function aggregateChats(rows,source,{partial=false}={}) {
  const idCounts=new Map();
  if(partial)for(const r of rows){const id=String(r.source_chat_id??'').trim();if(id)idCounts.set(id,(idCounts.get(id)??0)+1);}
  let excludedRows=0;
  const valid=[], ids=new Set(); let duplicateIds=0, invalidIntervals=0, positiveDurationRows=0, missingDuration=0;
  for(const r of rows){
    const id=String(r.source_chat_id??'').trim(); if(id&&ids.has(id))duplicateIds++;if(id)ids.add(id);
    const raw=number(r.duration_seconds), start=timestamp(r.start_at), end=timestamp(r.end_at);
    if(raw===null||raw<0)missingDuration++;
    const invalidInterval=!Number.isFinite(start)||!Number.isFinite(end)||end<=start;
    if(invalidInterval)invalidIntervals++;
    if(partial&&(invalidInterval||raw===null||raw<0||(id&&idCounts.get(id)>1))){excludedRows++;continue;}
    if(raw>0)positiveDurationRows++;
    if(invalidInterval)continue;
    const duration=source==='HERODASH'?raw:end-start;
    valid.push({start,end,duration,raw});
  }
  const starts=valid.map(r=>r.start).sort((a,b)=>a-b),ends=valid.map(r=>r.end).sort((a,b)=>a-b);
  let adjusted=0, eligible=0;
  for(const r of valid){if(r.duration===null||r.duration<0)continue;const n=bound(starts,r.end,true)-bound(ends,r.start,false);if(n>0){adjusted+=r.duration/n;eligible++;}}
  return {status:!rows.length?'NO_ROWS':invalidIntervals||duplicateIds||missingDuration?'INCOMPLETE':'OBSERVED',batchIds:batchIds(rows),rows:rows.length,handledChats:(partial?valid.length:rows.length)?positiveDurationRows:null,...(partial?{excludedRows}:{}),adjustedSecondsCandidate:eligible?adjusted:null,validAdjustmentRows:eligible,invalidIntervals,duplicateIds,missingDuration,storedAdjustedSeconds:rows.some(r=>number(r.adjusted_chat_seconds)!==null)?sum(rows,'adjusted_chat_seconds'):null,method:'INCLUSIVE_OVERLAP_WITHIN_EMPLOYEE_AND_SOURCE_MONTH_NORMALIZED_TIMESTAMPS'};
}
// Latest observed modification per case within the requested month. This is NOT
// the exact historical export; intermediate changes not captured by imports are unavailable.
export function aggregateEmailEvidence(data,period) {
  const latest=new Map(),current=new Map(); let invalid=0;
  const validRows = rows=>rows.filter(r=>{const id=String(r.source_case_id??'').trim().toLowerCase(), d=date(r.source_modified_on); if(!id||!d||d<period.from||d>=period.end){invalid++;return false;}return true;});
  const add=(map,r)=>{const id=String(r.source_case_id).trim().toLowerCase();const time=String(r.source_modified_on).replace('T',' ');const employee=norm(r.modified_by_sibs_id), mapping=String(r.modified_by_mapping_status??'').toUpperCase();const old=map.get(id);if(!old||time>old.time)map.set(id,{time,employee,mapping,conflict:false});else if(time===old.time&&(employee!==old.employee||mapping!==old.mapping))old.conflict=true;};
  const currents=validRows(data.current);currents.forEach(r=>{add(current,r);add(latest,r);});validRows(data.observed).forEach(r=>add(latest,r));
  const counts=map=>{const by=new Map();let conflicts=0,unmapped=0;for(const r of map.values()){if(r.conflict){conflicts++;continue;}if(r.mapping!=='MATCHED'||!r.employee){unmapped++;continue;}by.set(r.employee,(by.get(r.employee)||0)+1);}return {by,conflicts,unmapped,total:map.size};};
  return {current:counts(current),observed:counts(latest),invalid};
}
function index(rows){const m=new Map();for(const r of rows){const k=norm(r.employee_uid);if(!k)continue;if(!m.has(k))m.set(k,[]);m.get(k).push(r);}return m;}
export async function aggregateEmployeeSources(repo,{month,occupancyBatchIds,performanceBatchIds,coverageMode,window,employeeIds,candidateRows,rosterRows,emailData,emailEvidence}){
  const partial=coverageMode==='OBSERVED_PARTIAL';
  const calendar=monthlyPeriod(month),period=window?employeeSourceWindow(month,window.from,window.last):calendar,occIds=validateBatchIds(occupancyBatchIds),perfIds=validateBatchIds(performanceBatchIds);
  const candidates=candidateRows??await repo.candidates(period);
  for(const [ids,pattern] of [[occIds,/AGENT_OCCUPANCY/i],[perfIds,/AGENT_PERFORMANCE/i]])for(const id of ids){if(!candidates.some(b=>Number(b.id)===id&&pattern.test(b.profile_code)))throw new Error(`Batch ${id} is not an eligible candidate for the selected domain/month.`);}
  // Serial queries on the same transaction connection; no cross-domain raw joins.
  const scoped=employeeIds?new Set(employeeIds.map(norm)):null;
  const filter=rows=>scoped?rows.filter(r=>scoped.has(norm(r.employee_uid))):rows;
  const queryPeriod=scoped?{...period,employeeIds:[...scoped]}:period;
  const roster=index(filter(rosterRows??await repo.roster(period))),occ=index(filter(await repo.occupancy(queryPeriod,occIds))),perf=index(filter(await repo.performance(queryPeriod,perfIds))),act=index(filter(await repo.activity(queryPeriod))),doc=index(filter(await repo.documented(queryPeriod))),chat=index(filter(await repo.chats(queryPeriod))),qa=index(filter(await repo.quality(queryPeriod)));
  // The shared email read covers the report cutoff. Attribute each case within
  // the employee window, not once over the entire month and then clip counts.
  const rawEmail=emailEvidence?null:emailData??await repo.emails(period);
  const within=rows=>rows.filter(r=>{const d=date(r.source_modified_on);return !/^\d{4}-\d{2}-\d{2}$/.test(d)||(d>=period.from&&d<period.end);});
  const email=emailEvidence??aggregateEmailEvidence(emailData?{current:within(rawEmail.current),observed:within(rawEmail.observed)}:rawEmail,period);
  const uids=scoped?[...scoped].sort():[...new Set([...roster.keys(),...occ.keys(),...perf.keys(),...act.keys(),...doc.keys(),...chat.keys(),...qa.keys(),...email.current.by.keys(),...email.observed.by.keys()])].sort();
  const pick=(m,k)=>m.get(k)||[];
  return {status:'PROVISIONAL_SOURCE_EVIDENCE_ONLY',...(partial?{coverageMode}:{}),period,selection:{occupancyBatchIds:occIds,performanceBatchIds:perfIds},candidateRosterCount:roster.size,emailDiagnostics:{currentCases:email.current.total,observedCases:email.observed.total,currentConflicts:email.current.conflicts,observedConflicts:email.observed.conflicts,currentUnmapped:email.current.unmapped,observedUnmapped:email.observed.unmapped,invalidRows:email.invalid},
    limitations:['Current ledger is a candidate roster, not historical eligibility proof. No ranking or task-order score is calculated.','No rows is not verified zero activity. Coverage gaps and canonical ingestion exclusions need reconciliation. An empty batch selection intentionally excludes that domain.','Email is latest observed case attribution, not verified WFM export row-count parity.','Chat candidate uses normalized timestamps, inclusive overlap, and full elapsed Fuse duration; not exact WFM helper timestamp reconstruction.','No official KPI or incentive scoring.'],
    employees:uids.map(k=>{
      const occupancyBySource=Object.fromEntries(SOURCES.map(s=>[s,occupancy(pick(occ,k).filter(r=>r.source_system===s),period,s,partial)]));
      const heroDashPerformance=performance(pick(perf,k).filter(r=>r.source_system==='HERODASH'),period,partial);
      const chats=Object.fromEntries(SOURCES.map(s=>[s,aggregateChats(pick(chat,k).filter(r=>r.source_system===s),s,{partial})]));
      const observed=(items)=>({observedSum:items.some(([,value])=>value!==null)?items.reduce((n,[,v])=>n+(v??0),0):null,contributingSources:items.filter(([,v])=>v!==null).map(([source])=>source),unresolvedSources:items.filter(([,v])=>v===null).map(([source])=>source)});
      return {sibsId:k,...(window?{sourceWindow:period,emailDiagnostics:{observedConflicts:email.observed.conflicts,invalidRows:email.invalid}}:{}),rosterCandidates:pick(roster,k),occupancy:occupancyBySource,heroDashPerformance,heroDashActivity:aggregateHeroDashActivity(pick(act,k).filter(r=>r.source_system==='HERODASH'),period,{partial}),documentedCalls:documented(pick(doc,k)),emails:{currentCanonicalCount:email.current.by.get(k)??null,observedHistoricalCandidateCount:email.observed.by.get(k)??null},chats,quality:quality(pick(qa,k)),observedRollups:{handledCalls:observed(SOURCES.map(s=>[s,occupancyBySource[s].handledCalls])),callHandlingSeconds:observed([['FUSECOM',occupancyBySource.FUSECOM.handlingSeconds],['FUSENET',occupancyBySource.FUSENET.handlingSeconds],['HERODASH',heroDashPerformance.handlingSeconds]]),handledChats:observed(SOURCES.map(s=>[s,chats[s].handledChats])),adjustedChatSeconds:observed(SOURCES.map(s=>[s,(chats[s].status==='OBSERVED'||(partial&&chats[s].status==='INCOMPLETE'))?chats[s].adjustedSecondsCandidate:null]))}};
    })};
}
