import {resolveManagementEodScope,assertManagementEodSkills} from '../../services/usVisa/managementEodScope.js';
import {isManagementViewer} from '../../services/usVisa/usVisaManagementAuthorization.js';
export function createManagementEodGuard(kind,{readSnapshot,callSkills,chatSkills}={}){
  return async(req,res,next)=>{
    if(!isManagementViewer(req.user))return next();
    try{
      const snapshot=await (readSnapshot||(await import('../../services/taskOrderManagement/taskOrderVersionService.js')).readVersionSnapshot)('current');
      const type=kind==='metadata'?(req.query.reportType==='PROFILE_ONLY'?'profiles':req.query.reportType==='SKILL_STATISTICS'?'metadataCalls':'metadataChats'):kind;
      const scoped=resolveManagementEodScope(req.usVisaManagementScope,snapshot,req.query,type);
      const options={managementEodPairs:scoped.pairs};
      const getCalls=async()=> (callSkills||(await import('../../repositories/usVisa/skillStatistics/usVisaSkillStatisticsCallsReportRepository.js')).getDistinctSkillStatisticsSkillsByCountry)(options);
      const getChats=async()=> (chatSkills||(await import('../../repositories/usVisa/chats/usVisaChatKpiRepository.js')).getDistinctChatSkillsByCountry)(options);
      if(kind==='metadata'||kind==='callSkills'){
        const profileOnly=kind==='metadata'&&type==='profiles';
        const callMap=profileOnly||scoped.empty?{}:await getCalls();
        if(kind==='callSkills')return res.json({success:true,data:callMap});
        const metadata={success:true,taskOrders:scoped.taskOrders,countryScopes:scoped.countryScopes,taskOrderVersion:scoped.version};
        if(profileOnly)return res.json({...metadata,skillsByCountry:{}});
        if(type==='metadataCalls')return res.json({...metadata,data:callMap});
        const chatMap=scoped.empty?{}:await getChats();
        const merged={...callMap};for(const [country,skills] of Object.entries(chatMap))merged[country]=[...new Set([...(merged[country]||[]),...skills])];
        return res.json({...metadata,data:merged,chatSkillsByCountry:chatMap,chatCountryScopes:scoped.countryScopes});
      }
      if(scoped.empty)return res.json({success:true,data:[],resolvedDate:req.query.date||null,...(kind==='calls'?{coverage:{status:'MISSING',selectedSkillGroups:0,missingSkillGroups:[]},metricSource:'SKILL_STATISTICS'}:{}),...(kind==='chats'?{availableTaskOrders:scoped.taskOrders.map(o=>o.value)}:{}),taskOrderVersion:scoped.version,dateFrom:req.query.dateFrom,dateTo:req.query.dateTo});
      if(scoped.skills.length)assertManagementEodSkills(scoped.skills,kind==='calls'?await getCalls():await getChats());
      req.managementEod=scoped;
      return next();
    }catch(error){return res.status(error.status===403?403:503).json({success:false,code:error.status===403?error.code:'EOD_SCOPE_UNAVAILABLE',message:error.status===403?error.message:'Unable to verify the current EOD operational scope.'});}
  };
}
