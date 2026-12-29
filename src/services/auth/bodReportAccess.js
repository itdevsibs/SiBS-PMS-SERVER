// Explicit standard US Visa report endpoints only. AI and FrontSteps are deferred.
// Applies to both assigned-account and inferred BOD roles.
const reads = new Set([
  '/api/users/me',
  ...['calls','calls-report','calls-report/skills','skills','emails','emails-report','chat-report','documented-calls-aht-report','quality-audit','quality-audit-report','occupancy','utilization','absenteeism','occupancy-report','utilization-report','absenteeism-report','headcount-report','task-order-versions'].map(p=>`/api/kpis/${p}`),
  ...['employee-summary','employee-kpi','employee-incentives','employee-kpi/configuration','employee-kpi/data-coverage'].map(p=>`/api/kpis/us-visa/${p}`),
]);
const posts = new Set(['/api/users/refresh','/api/kpis/task-order-version-comparison','/api/kpis/evidence/renew','/api/kpis/evidence/release']);
export function bodReportRouteAllowed(method,url){
  const path=String(url??'').split('?')[0].replace(/\/+$/,'');
  if(method==='POST')return posts.has(path);
  if(method!=='GET')return false;
  return reads.has(path)||/^\/api\/kpis\/quality-audit-report\/\d{1,20}$/.test(path)||/^\/api\/kpis\/us-visa\/employee-kpi\/employees\/(?:SIB-)?\d{1,15}(?:\/daily-history)?$/i.test(path);
}
export const isBodAuthorization = authorization => Number(authorization?.access)===6;
