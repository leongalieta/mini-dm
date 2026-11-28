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
