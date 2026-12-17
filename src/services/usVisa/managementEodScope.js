// Operational EOD authorization; never use this scope for employee records.
import {buildActiveTaskOrderFilterOptions} from '../taskOrderManagement/taskOrderFilterProfiles.js';
import {normalizeCountryOwnershipKey,expandSkillStatisticsCountryAliases} from '../kpi/usVisa/calls/skillStatisticsTaskOrderOwnership.js';
import {buildSkillCategoryFilter} from '../kpi/usVisa/skillCategorySql.js';
import {managementDenied} from './usVisaManagementAuthorization.js';
const sources=['FUSECOM','FUSENET','HERODASH'];
const deny=(code)=>{throw managementDenied(code,'Selected EOD filter is outside your authorized operational scope.');};
function list(v,all=[]){
  if(v===undefined||v===null||v==='')return [];
  if(typeof v!=='string')deny('EOD_INVALID_FILTER');
  const values=[...new Set(v.split(',').map(x=>x.trim()).filter(Boolean))];
  if(values.some(x=>all.includes(x.toUpperCase()))){if(values.length!==1)deny('EOD_INVALID_FILTER');return [];}
  return values;
}
const key=normalizeCountryOwnershipKey;
export function resolveManagementEodScope(scope,snapshot,query={},kind='calls'){
  if(!scope||!Array.isArray(scope.taskOrderIds))deny('EOD_SCOPE_REQUIRED');
  if(query.taskOrderVersionId!=null&&query.taskOrderVersionId!=='current')deny('EOD_CURRENT_VERSION_REQUIRED');
  const allowedKeys=new Set(['taskOrderVersionId','taskOrder','sourceSystem','source','country','skill','date','dateFrom','dateTo','reportType','_t']);
  if(Object.entries(query).some(([k,v])=>!allowedKeys.has(k)||typeof v!=='string'))deny('EOD_INVALID_FILTER');
  if(query._t!==undefined&&!/^\d{1,16}$/.test(query._t))deny('EOD_INVALID_FILTER');
  if(query.sourceSystem&&query.source&&query.sourceSystem!==query.source)deny('EOD_INVALID_FILTER');
  if(['calls','chats','emails'].includes(kind)){
    const from=query.dateFrom||query.date,to=query.dateTo||query.date;
    const validDate=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&!Number.isNaN(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v;
    if(!validDate(from)||!validDate(to)||from!==to||from>scope.today||(query.date&&query.date!==from))deny('EOD_INVALID_REPORT_DATE');
  }
  const requested=list(query.taskOrder,['ALL','ALL TASK ORDERS']).map(x=>x.toUpperCase());
  const requestedSources=list(query.sourceSystem||query.source,['US_VISA','US VISA','ALL']).map(x=>x.toUpperCase());
  if(requestedSources.some(x=>!sources.includes(x)))deny('EOD_SOURCE_OUT_OF_SCOPE');
  const teamLeader=scope.accessValue===8;
  // Source selection belongs to OM/WFM only; TL uses the source(s) of the assigned TO.
  if(teamLeader&&requestedSources.length)deny('EOD_TL_SOURCE_FILTER_RESTRICTED');
  const isEmail=kind==='emails'||kind==='profiles';
  if(isEmail&&(requestedSources.length||query.skill))deny('EOD_INVALID_FILTER');
  // Fail closed if TL-specific ledger evidence is absent. Keep OM scope unchanged.
  const authorized=new Set(teamLeader?(scope.eodTaskOrderIds||[]):scope.taskOrderIds);
  const active=buildActiveTaskOrderFilterOptions(snapshot.profiles);
  // Resolve ownership against the complete snapshot before filtering it. A country
  // claimed by two profiles must not become unique merely by removing one profile.
  const owners=new Map();
  for(const c of snapshot.countries){for(const alias of [c.countryKey,c.countryLabel,...(c.countryAliases||[])]){
    const k=key(alias);if(!k)continue;const set=owners.get(k)||new Set();set.add(String(c.profileId));owners.set(k,set);
  }}
  const options=active.filter(o=>authorized.has(o.value)&&(isEmail||sources.includes(o.sourceSystem)));
  if(requested.some(x=>!options.some(o=>o.value===x)))deny('EOD_TASK_ORDER_OUT_OF_SCOPE');
  const availableSources=new Set(options.map(o=>o.sourceSystem));
  if(requestedSources.some(x=>!availableSources.has(x)))deny('EOD_SOURCE_OUT_OF_SCOPE');
  const selected=options.filter(o=>(!requested.length||requested.includes(o.value))&&(!requestedSources.length||requestedSources.includes(o.sourceSystem)));
  if(requested.some(x=>!selected.some(o=>o.value===x)))deny('EOD_TASK_ORDER_SOURCE_MISMATCH');
  const requestedCountries=list(query.country,['ALL','ALL COUNTRIES']);
  if(isEmail&&requestedCountries.length>1)deny('EOD_INVALID_FILTER');
  const selectedKeys=new Set(requestedCountries.map(key));
  const countryScopes=Object.fromEntries(selected.map(o=>[o.value,[]]));
  const pairs=[];const countryKeys=new Set();const eligibleCountryKeys=new Set();
  for(const o of selected){
    const labels=[];
    for(const c of snapshot.countries.filter(c=>String(c.profileId)===String(o.profileId))){
      const aliases=[c.countryKey,c.countryLabel,...(c.countryAliases||[])].filter(Boolean);
      // Reject ambiguous aliases as a unit; fail closed on conflicting ownership.
      if(!aliases.length||aliases.some(a=>owners.get(key(a))?.size!==1))continue;
      for(const a of aliases)countryKeys.add(key(a));
      if(selectedKeys.size&&!aliases.some(a=>selectedKeys.has(key(a))))continue;
      countryScopes[o.value].push(c.countryLabel);labels.push(...aliases);for(const a of aliases)eligibleCountryKeys.add(key(a));
    }
    if(labels.length&&o.sourceSystem)pairs.push({sourceSystem:o.sourceSystem,countries:expandSkillStatisticsCountryAliases(labels)});
  }
  if(requestedCountries.some(c=>!countryKeys.has(key(c))))deny('EOD_COUNTRY_OUT_OF_SCOPE');
  const taskOrders=selected.map(o=>o.value);
  const skills=list(query.skill,['ALL','ALL SKILLS']);
  const version={id:snapshot.version.id,versionNumber:snapshot.version.versionNumber,label:snapshot.version.label,isCurrentAtResolution:true};
  // The original report receives only an explicit, server-derived nonempty TO list.
  const reportQuery={...query,taskOrder:taskOrders.join(','),taskOrderVersionId:String(version.id)};
  delete reportQuery._t;delete reportQuery.reportType;
  if(!isEmail){reportQuery.sourceSystem=requestedSources.join(',')||'US_VISA';delete reportQuery.source;}
  if(requestedCountries.length)reportQuery.country=requestedCountries.join(',');else delete reportQuery.country;
  if(!skills.length)delete reportQuery.skill;
  return {taskOrders:selected,countryScopes,pairs,skills,version,reportQuery,eligibleCountryKeys:[...eligibleCountryKeys],empty:!taskOrders.length||!eligibleCountryKeys.size||(!isEmail&&!pairs.length)};
}
export function assertManagementEodSkills(skills,skillMap){
  const names=new Set(Object.values(skillMap||{}).flat().map(x=>String(x).toLowerCase()));
  if(skills.some(s=>!buildSkillCategoryFilter('c.skill_name_raw',s)&&!names.has(s.toLowerCase())))deny('EOD_SKILL_OUT_OF_SCOPE');
}
// The SQL column expression is a trusted constant supplied by the repository.
// Parameterized source-country pairs prevent the independent IN-list cross product.
export function appendManagementEodPairs(conditions,values,pairs,countrySql,repeatCountries=1){
  if(pairs===undefined)return;
  const clauses=[];
  for(const pair of pairs||[]){
    if(!sources.includes(pair.sourceSystem)||!pair.countries?.length)continue;
    const placeholders=pair.countries.map(()=>'?').join(', ');
    clauses.push(`(c.source_system = ? AND ${countrySql(placeholders)})`);
    values.push(pair.sourceSystem);
    for(let i=0;i<repeatCountries;i++)values.push(...pair.countries);
  }
  conditions.push(clauses.length?`(${clauses.join(' OR ')})`:'1 = 0');
}
