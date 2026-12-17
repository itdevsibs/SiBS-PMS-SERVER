// Verifies the existing two JWT session types and revalidates elevated authority.
import jwt from 'jsonwebtoken';
import { revalidateAdminSession, fallbackRouteAllowed, loadCurrentIdentity, isFrontStepsRequest, loadFrontStepsInterfaceGrants, projectIndependentFrontStepsAccess } from '../services/auth/pmsAuthorizationService.js';

export function createAuthMiddleware({revalidate=revalidateAdminSession,verifyIdentity=loadCurrentIdentity,verifyInterfaces=loadFrontStepsInterfaceGrants}={}) {
return async (req,res,next) => {
  let token, source;
  if(req.cookies?.admin_token){token=req.cookies.admin_token;source='admin';}
  else if(req.cookies?.token){token=req.cookies.token;source='employee';}
  else if(req.headers.authorization?.startsWith('Bearer ')){token=req.headers.authorization.slice(7).trim();source='bearer';}
  if(!token) return res.status(401).json({success:false,message:'Unauthorized - No token provided',code:'NO_TOKEN'});
  let decoded, type;
  try {
    if(source==='bearer'){
      // Unverified claims only select the verification key, never grant authority.
      type=jwt.decode(token)?.tokenType;
      if(!['admin','employee'].includes(type)){
        // Compatibility for legacy bearer employee tokens without tokenType.
        try {decoded=jwt.verify(token,process.env.JWT_SECRET);type='employee';}
        catch {decoded=jwt.verify(token,process.env.JWT_ADMIN_SECRET);type='admin';}
      }
    } else type=source;
    if(!decoded) decoded=jwt.verify(token,type==='admin'?process.env.JWT_ADMIN_SECRET:process.env.JWT_SECRET);
    if(!decoded||typeof decoded!=='object'||(decoded.tokenType&&decoded.tokenType!==type)) throw new jwt.JsonWebTokenError('Invalid token type');
    if(type==='employee'&&(Number(decoded.adminAccess??decoded.admin_access??0)>0||(decoded.role&&!['employee','agent'].includes(decoded.role)))) throw new jwt.JsonWebTokenError('Invalid employee session role');
  } catch(error) {
    return res.status(401).json({success:false,message:error.name==='TokenExpiredError'?'Token expired':'Invalid token',code:error.name==='TokenExpiredError'?'TOKEN_EXPIRED':'INVALID_TOKEN'});
  }
  req.user={...decoded,tokenType:type,tokenSource:source};
  if(type==='employee') {
    try { req.pmsIdentity=await verifyIdentity(req.user); }
    catch(error) {
      const unavailable=error?.status===503||!error?.status;
      return res.status(unavailable?503:401).json({success:false,code:unavailable?'AUTHORIZATION_UNAVAILABLE':'AUTHORIZATION_CHANGED',message:unavailable?'Unable to verify authorization. Please retry.':'Authorization changed. Please sign in again.'});
    }
    req.user.role='employee';req.user.adminAccess=null;req.user.admin_access=null;req.user.assignedAccountIds=[];
  } else {
    try {
      // The resolver verifies current identity and the current assignment or Kronos classification.
      req.pmsAuthorization=await revalidate(req.user);
      req.pmsIdentity=req.pmsAuthorization.identity;
      if(!fallbackRouteAllowed(req.pmsAuthorization,req.method,req.originalUrl)) {
        // This does not issue another JWT. It keeps an independently granted FrontSteps
        // interface usable at its pre-fallback (employee) authorization level.
        const independent = req.pmsAuthorization.source==='KRONOS_FALLBACK' && isFrontStepsRequest(req.originalUrl)
          ? projectIndependentFrontStepsAccess(req.user,await verifyInterfaces(req.user)) : null;
        if(!independent) return res.status(403).json({success:false,code:'OPERATIONAL_SCOPE_REQUIRED',message:'This role requires verified operational authorization for the requested module.'});
        req.user=independent;
      }
      res.set?.('Cache-Control','private, no-store');
    } catch(error) {
      const unavailable=error?.status===503||!error?.status;
      return res.status(unavailable?503:401).json({success:false,code:unavailable?'AUTHORIZATION_UNAVAILABLE':'AUTHORIZATION_CHANGED',message:unavailable?'Unable to verify authorization. Please retry.':'Authorization changed. Please sign in again.'});
    }
  }
  return next();
};
}
export default createAuthMiddleware();
