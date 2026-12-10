import {listImportHistoryLogs,clearImportHistoryLogs,createImportHistoryLog,normalizeImportAction,resolveImportHistoryActor} from "../../repositories/shared/importHistoryRepository.js";
function respondError(res,error,message) {
  if(error.status) return res.status(error.status).json({success:false,message:error.message});
  console.error(message,{code:error.code});return res.status(500).json({success:false,message});
}
export async function getImportHistory(req,res) {
  try {return res.json({success:true,...await listImportHistoryLogs(req.query)});} catch(error){return respondError(res,error,"Unable to load import history.");}
}
// Only the legacy browser-only YOMDEL workflow needs a client-reported event.
// US Visa events are recorded from authoritative server transactions.
export async function recordLocalImportHistory(req,res) {
  try {
    const action=normalizeImportAction(req.body?.action);
    const account=String(req.body?.account||"").trim().toUpperCase();
    const fileName=String(req.body?.fileName||"").trim();
    const rawDataTitle=String(req.body?.rawDataTitle||"").trim();
    if(!["YOMDEL","YUM-DEL"].includes(account)||!fileName||fileName.length>255||!rawDataTitle||rawDataTitle.length>191) return res.status(400).json({success:false,message:"Only valid local-account import activities can be reported here."});
    const actor=await resolveImportHistoryActor(req);
    const id=await createImportHistoryLog({...actor,action,account,rawDataTitle,fileName,message:`${action==="imported"?"Imported":"Removed"} ${fileName} ${action==="imported"?"to":"from"} ${account} - ${rawDataTitle}.`});
    return res.status(201).json({success:true,data:{id}});
  } catch(error){return respondError(res,error,"Unable to record local import history.");}
}
export async function clearImportHistory(req,res) {
  try {
    const reason=typeof req.body?.reason==="string"?req.body.reason.trim():"";
    if(req.body?.confirmation!=="CLEAR IMPORT HISTORY"||!reason||reason.length>500) return res.status(400).json({success:false,message:"Explicit confirmation and a reason (1–500 characters) are required."});
    const actor=await resolveImportHistoryActor(req);
    const deletedCount=await clearImportHistoryLogs();
    // Separate server operational log, not an import event. Durable retention depends on deployment log retention.
    console.info("IMPORT_HISTORY_CLEARED",JSON.stringify({sibsId:actor.sibsId,reason,deletedCount,at:new Date().toISOString()}));
    return res.json({success:true,deletedCount,message:"Import history cleared."});
  }catch(error){return respondError(res,error,"Unable to clear import history.");}
}
