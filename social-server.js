import { createServer } from "node:http";
const readOnly = new Set(["consultar_status","listar_perfis","listar_regras","consultar_estatisticas","consultar_historico","listar_rascunhos","listar_agendamentos"]);
const send=(res,status,obj)=>{res.writeHead(status,{"Content-Type":"application/json","Cache-Control":"no-store"});res.end(JSON.stringify(obj));};
createServer(async(req,res)=>{
  const path=new URL(req.url,"http://localhost").pathname;
  if(path==="/health") return send(res,200,{ok:true,service:"nexora-social-mcp",configured:!!(process.env.MCP_ACCESS_TOKEN&&process.env.DATABASE_URL)});
  if(path!=="/api/mcp"&&path!=="/mcp") return send(res,404,{error:"Not found"});
  if(!process.env.MCP_ACCESS_TOKEN||!process.env.DATABASE_URL) return send(res,503,{error:"Configuration pending"});
  try {
    if(req.method==="POST"){
      let raw="";
      for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>1000000)return send(res,413,{error:"Payload too large"});}
      req.body=JSON.parse(raw);
      if(req.body?.method==="tools/call"&&!readOnly.has(req.body?.params?.name))return send(res,403,{error:"Tool disabled in initial read-only deployment"});
    }
    const {default:handler}=await import("./api/mcp.js");
    if(req.body?.method==="tools/list"){
      const original=res.end.bind(res);
      res.end=(body,...args)=>{if(typeof body==="string"){try{const obj=JSON.parse(body);if(obj.result?.tools)obj.result.tools=obj.result.tools.filter(t=>readOnly.has(t.name));body=JSON.stringify(obj);}catch{}}return original(body,...args);};
    }
    await handler(req,res);
  }catch{if(!res.headersSent)send(res,400,{error:"Request failed"});else res.end();}
}).listen(Number(process.env.PORT||8080),"0.0.0.0");


// Read-only startup diagnostic. Never log tokens, asset IDs, names or raw API errors.
async function diagnoseMeta(){
 const token=process.env.META_ACCESS_TOKEN;
 if(!token){console.log("[meta-diagnostic] missing token");return;}
 const version=process.env.META_API_VERSION||"v23.0";
 if(!/^v\d+\.\d+$/.test(version))return;
 async function check(path,params={}){
  try{
   const url=new URL("https://graph.facebook.com/"+version+"/"+path);
   for(const [k,v] of Object.entries(params))url.searchParams.set(k,v);
   const r=await fetch(url,{headers:{Authorization:"Bearer "+token},signal:AbortSignal.timeout(12000)});
   const j=await r.json();
   if(!r.ok||j.error)return {ok:false,http:r.status,code:Number(j.error?.code)||null,subcode:Number(j.error?.error_subcode)||null};
   return {ok:true,data:j};
  }catch{return {ok:false,error:"network_or_timeout"};}
 }
 const summary=x=>x.ok?{ok:true,count:Array.isArray(x.data.data)?x.data.data.length:undefined,more:!!x.data.paging?.next}:x;
 const me=await check("me",{fields:"id"});
 const permissions=await check("me/permissions",{limit:"100"});
 const [pages,businesses,ads]=await Promise.all([check("me/accounts",{fields:"id,name,instagram_business_account{id,username}",limit:"100"}),check("me/businesses",{fields:"id",limit:"100"}),check("me/adaccounts",{fields:"id,name,account_status",limit:"100"})]);
 const ids=businesses.ok?businesses.data.data?.map(x=>x.id).filter(x=>/^\d+$/.test(x)).slice(0,20)||[]:[];
 const wa=await Promise.all(ids.map(id=>check(id+"/owned_whatsapp_business_accounts",{fields:"id",limit:"100"})));
 const igId=process.env.INSTAGRAM_BUSINESS_ID||process.env.IG_USER_ID;
 const ig=igId&&/^\d+$/.test(igId)?await check(igId,{fields:"id,username"}):null;
 const result={identity:summary(me),permissions:permissions.ok?{ok:true,granted:permissions.data.data?.filter(p=>p.status==="granted").map(p=>p.permission).filter(p=>typeof p==="string"&&/^[a-z_]+$/.test(p))||[]}:summary(permissions),pages:summary(pages),instagramLinked:pages.ok?pages.data.data?.filter(p=>p.instagram_business_account?.id).length:null,instagramDirect:ig?summary(ig):null,businesses:summary(businesses),ads:summary(ads),whatsapp:wa.map(summary)};
 console.log("[meta-diagnostic] "+JSON.stringify(result));
 const labels=x=>typeof x==="string"?x.slice(0,150):null;
 console.log("[meta-assets] "+JSON.stringify({pages:pages.ok?(pages.data.data||[]).map(p=>({name:labels(p.name),instagram:labels(p.instagram_business_account?.username)})):null,ads:ads.ok?(ads.data.data||[]).map(a=>({name:labels(a.name),status:a.account_status})):null}));
}
void diagnoseMeta().catch(()=>console.log("[meta-diagnostic] unexpected failure"));
