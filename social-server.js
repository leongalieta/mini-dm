import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
const send=(res,status,obj)=>{res.writeHead(status,{"Content-Type":"application/json","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"});res.end(JSON.stringify(obj));};
const version=process.env.META_API_VERSION||"v23.0";
const configured=()=>!!(process.env.MCP_ACCESS_TOKEN&&process.env.META_ACCESS_TOKEN);
function authorized(req){
 const secret=process.env.MCP_ACCESS_TOKEN;
 if(!secret)return false;
 const a=Buffer.from(req.headers.authorization||""),b=Buffer.from("Bearer "+secret);
 return a.length===b.length&&timingSafeEqual(a,b);
}
async function graph(path,params={}){
 if(!/^v\d+\.\d+$/.test(version))throw new Error("Invalid API version");
 const url=new URL("https://graph.facebook.com/"+version+"/"+path);
 for(const [k,v] of Object.entries(params))url.searchParams.set(k,String(v));
 const r=await fetch(url,{headers:{Authorization:"Bearer "+process.env.META_ACCESS_TOKEN},signal:AbortSignal.timeout(15000),redirect:"error"});
 const j=await r.json();
 if(!r.ok||j.error)throw new Error("Meta API: HTTP "+r.status+" code "+(Number(j.error?.code)||0));
 return j;
}
const pageFields="id,name,instagram_business_account{id,username}";
async function pages(){return (await graph("me/accounts",{fields:pageFields,limit:100})).data||[];}
const empty={type:"object",properties:{},additionalProperties:false};
const accountSchema={type:"object",properties:{account_id:{type:"string",pattern:"^[0-9]+$"},limit:{type:"integer",minimum:1,maximum:25}},required:["account_id"],additionalProperties:false};
const tools=[
 {name:"consultar_status",description:"Testa a conexão com a Meta, sem publicar ou modificar nada.",inputSchema:empty},
 {name:"listar_contas",description:"Lista páginas Facebook e perfis Instagram autorizados.",inputSchema:empty},
 {name:"listar_contas_anuncios",description:"Lista contas de anúncios disponíveis, somente leitura.",inputSchema:empty},
 {name:"listar_publicacoes_instagram",description:"Consulta publicações de um perfil Instagram autorizado.",inputSchema:accountSchema},
 {name:"listar_publicacoes_facebook",description:"Consulta publicações de uma página Facebook autorizada.",inputSchema:accountSchema}
];
async function run(name,args){
 if(name==="consultar_status"){await graph("me",{fields:"id"});return {ok:true,meta:true,mode:"read_only"};}
 if(name==="listar_contas")return await pages();
 if(name==="listar_contas_anuncios")return (await graph("me/adaccounts",{fields:"id,name,account_status",limit:100})).data||[];
 const id=args?.account_id,limit=args?.limit??10;
 if(typeof id!=="string"||!/^\d+$/.test(id)||!Number.isInteger(limit)||limit<1||limit>25)throw new Error("Invalid account or limit");
 const list=await pages();
 if(name==="listar_publicacoes_instagram"&&list.some(p=>p.instagram_business_account?.id===id))return (await graph(id+"/media",{fields:"id,caption,media_type,permalink,timestamp",limit})).data||[];
 if(name==="listar_publicacoes_facebook"&&list.some(p=>p.id===id))return (await graph(id+"/posts",{fields:"id,message,permalink_url,created_time",limit})).data||[];
 throw new Error("Unknown tool or unauthorized account");
}
createServer(async(req,res)=>{
 const path=new URL(req.url,"http://localhost").pathname;
 if(path==="/health"&&req.method==="GET")return send(res,200,{ok:true,service:"nexora-social-mcp",configured:configured()});
 if(path!=="/api/mcp"&&path!=="/mcp")return send(res,404,{error:"Not found"});
 if(!configured())return send(res,503,{error:"Configuration pending"});
 if(!authorized(req)){res.setHeader("WWW-Authenticate","Bearer");return send(res,401,{error:"Unauthorized"});}
 if(req.method!=="POST"){res.setHeader("Allow","POST");return send(res,405,{error:"Method not allowed"});}
 let id=null;
 try{
  let raw="";for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>1000000)return send(res,413,{error:"Payload too large"});}
  const body=JSON.parse(raw);id=body.id??null;
  if(body.jsonrpc!=="2.0"||typeof body.method!=="string")return send(res,400,{jsonrpc:"2.0",id,error:{code:-32600,message:"Invalid request"}});
  if(body.id===undefined){res.writeHead(202);return res.end();}
  let result;
  switch(body.method){
   case "initialize":result={protocolVersion:["2025-03-26","2025-06-18","2025-11-25"].includes(body.params?.protocolVersion)?body.params.protocolVersion:"2025-03-26",capabilities:{tools:{}},serverInfo:{name:"nexora-social-mcp",version:"1.0.0"}};break;
   case "ping":result={};break;
   case "tools/list":result={tools};break;
   case "tools/call":{
    const name=body.params?.name;
    if(!tools.some(t=>t.name===name))return send(res,200,{jsonrpc:"2.0",id,error:{code:-32602,message:"Unknown tool"}});
    try{const value=await run(name,body.params?.arguments||{});result={content:[{type:"text",text:JSON.stringify(value)}]};}
    catch(e){result={isError:true,content:[{type:"text",text:"Consulta falhou: "+(String(e.message).startsWith("Meta API:")?e.message:"Verifique a conta e a conexão.")}]};}break;
   }
   default:return send(res,200,{jsonrpc:"2.0",id,error:{code:-32601,message:"Method not found"}});
  }
  return send(res,200,{jsonrpc:"2.0",id,result});
 }catch{return send(res,400,{jsonrpc:"2.0",id,error:{code:-32700,message:"Invalid request"}});}
}).listen(Number(process.env.PORT||8080),"0.0.0.0",async()=>{
 if(!configured())return;
 try{
  const [p,a]=await Promise.all([pages(),graph("me/adaccounts",{fields:"id,name",limit:100})]);
  console.log("[mcp-ready] "+JSON.stringify({tools:tools.length,pages:p.map(x=>({name:x.name,instagram:x.instagram_business_account?.username})),ads:(a.data||[]).map(x=>x.name)}));
 }catch{console.log("[mcp-ready] Meta check failed");}
});
