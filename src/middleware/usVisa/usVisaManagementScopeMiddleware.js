import { isManagementViewer, resolveVerifiedUsVisaManagementScope, managementDenied, assertManagementCurrentDay } from '../../services/usVisa/usVisaManagementAuthorization.js';

// Existing privileged roles are unaffected. Call after authentication and role allowlist.
export function createManagementScopeGuard(resolveScope=resolveVerifiedUsVisaManagementScope) {
  return async (req,res,next)=>{
    if (!isManagementViewer(req.user)) return next();
    res.set?.('Cache-Control','private, no-store');
    res.set?.('Vary','Cookie, Authorization, Origin');
    try {
      req.usVisaManagementScope=await resolveScope(req.user,{authorization:req.pmsAuthorization});
      return next();
    } catch(error) {
      return res.status(error.status===403?403:503).json({success:false,code:error.status===403?error.code:'US_VISA_SCOPE_UNAVAILABLE',message:error.status===403?error.message:'Unable to verify your US Visa management scope.'});
    }
  };
}
export const requireVerifiedManagementScope=createManagementScopeGuard();
export function restrictManagementRead(req,res,next) {
  if (isManagementViewer(req.user) && req.method!=='GET') return res.status(403).json({success:false,code:'US_VISA_ACTION_NOT_AUTHORIZED',message:'This management action is not authorized.'});
  return next();
}
export function denyUnscopedManagementReport(req,res,next) {
  if (!isManagementViewer(req.user)) return next();
  return res.status(403).json({success:false,code:'US_VISA_SCOPED_REPORT_PENDING',message:'This report is not yet authorized for management scope.'});
}
export function requireCurrentManagementReport(req,res,next) {
  try {
    const scope=req.usVisaManagementScope;
    if (!scope) throw managementDenied();
    assertManagementCurrentDay(scope,req.query);
    if (!scope.agentUids.length) {
      // No source query or sentinel is necessary for an empty authorized population.
      const om=scope.accessValue===5;
      return res.json({success:true,data:{scope:{role:scope.role,...(om?{operationsManagerUid:scope.employeeUid,teamLeaderUids:[]}:{teamLeaderUid:scope.employeeUid}),employeeUids:[],taskOrderIds:[]},metadata:{period:'custom',dateFrom:scope.today,dateTo:scope.today},summary:{},...(om?{teamLeaders:[]}:{agents:[]})}});
    }
    return next();
  }
  catch(error) { return res.status(403).json({success:false,code:error.code,message:error.message}); }
}
