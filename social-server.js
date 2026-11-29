import { createServer } from "node:http";
import { timingSafeEqual, randomBytes, createHash, createHmac } from "node:crypto";
const send=(res,status,obj)=>{res.writeHead(status,{"Content-Type":"application/json","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"});res.end(JSON.stringify(obj));};
const version=process.env.META_API_VERSION||"v23.0";
const configured=()=>!!(process.env.MCP_ACCESS_TOKEN&&process.env.META_ACCESS_TOKEN);

const issuer="https://social-mcp-production-3e92b771.up.railway.app";
const resource=issuer+"/api/mcp";
const callback="https://chatgpt.com/connector_platform_oauth_redirect";
const scope="social.read social.publish whatsapp.send";
const metadata=issuer+"/.well-known/oauth-protected-resource/api/mcp";
const codes=new Map(), pending=new Map();
const random=()=>randomBytes(32).toString("base64url");
const hash=s=>createHash("sha256").update(s).digest("base64url");
const equal=(a,b)=>{const x=Buffer.from(String(a)),y=Buffer.from(String(b));return x.length===y.length&&timingSafeEqual(x,y);};
const sign=s=>createHmac("sha256",process.env.MCP_ACCESS_TOKEN).update(s).digest("base64url");
// Domain-separated signed credentials survive service restarts. Refresh grants have a fixed absolute lifetime.
const accessLifetime=8*60*60, refreshLifetime=30*24*60*60;
function issueCredential(kind,claims,exp){
 const data=Buffer.from(JSON.stringify({...claims,kind,exp,jti:random()})).toString("base64url");
 return data+"."+sign("oauth-credential-v2:"+data);
}
function readCredential(raw,kind){
 if(typeof raw!=="string"||raw.length>4096||! /^[\w-]+\.[\w-]{43}$/.test(raw))return null;
 const [data,signature]=raw.split(".");
 if(!equal(signature,sign("oauth-credential-v2:"+data)))return null;
 try{const t=JSON.parse(Buffer.from(data,"base64url").toString("utf8"));
 return t.kind===kind&&t.aud===resource&&validClient(t.client)&&Number.isFinite(t.exp)&&t.exp>Date.now()&&typeof t.scope==="string"&&t.scope.split(" ").every(x=>scope.split(" ").includes(x))?t:null;}catch{return null;}
}
function tokenResponse(claims,refreshExp){
 const remaining=Math.floor((refreshExp-Date.now())/1000);
 const lifetime=Math.min(accessLifetime,remaining);
 if(lifetime<=0)return null;
 return {access_token:issueCredential("access",claims,Date.now()+lifetime*1000),token_type:"Bearer",expires_in:lifetime,scope:claims.scope,refresh_token:issueCredential("refresh",claims,refreshExp)};
}
const validClient=id=>typeof id==="string"&&/^[\w-]{43}\.[\w-]{43}$/.test(id)&&equal(id.split(".")[1],sign(id.split(".")[0]));
function put(map,k,v){for(const [key,item] of map)if(item.exp<=Date.now())map.delete(key);if(map.size>=1000)throw Error("Capacity");map.set(k,v);}
function get(map,k){const v=map.get(k);return v&&v.exp>Date.now()?v:null;}
async function body(req){let s="";for await(const c of req){s+=c;if(Buffer.byteLength(s)>16384)throw Error("Too large");}return s;}
function form(res,status,content){res.writeHead(status,{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store","Referrer-Policy":"no-referrer","Content-Security-Policy":"default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self' https://chatgpt.com; frame-ancestors 'none'; base-uri 'none'","X-Content-Type-Options":"nosniff"});res.end(content);}
const resourceDoc={resource,authorization_servers:[issuer],scopes_supported:scope.split(" "),bearer_methods_supported:["header"]};
const authDoc={issuer,authorization_endpoint:issuer+"/oauth/authorize",token_endpoint:issuer+"/oauth/token",registration_endpoint:issuer+"/oauth/register",response_types_supported:["code"],grant_types_supported:["authorization_code","refresh_token"],token_endpoint_auth_methods_supported:["none"],code_challenge_methods_supported:["S256"],scopes_supported:scope.split(" "),authorization_response_iss_parameter_supported:true};
let failureCount=0, windowStart=0;
async function oauth(req,res,url){
 const path=url.pathname;
 if(req.method==="GET"&&["/.well-known/oauth-protected-resource","/.well-known/oauth-protected-resource/api/mcp","/.well-known/oauth-protected-resource/mcp"].includes(path))return send(res,200,resourceDoc);
 if(req.method==="GET"&&["/.well-known/oauth-authorization-server","/.well-known/openid-configuration"].includes(path))return send(res,200,authDoc);
 if(!path.startsWith("/oauth/"))return false;
 if(!configured())return send(res,503,{error:"temporarily_unavailable"});
 try{
 if(path==="/oauth/register"&&req.method==="POST"){
  const j=JSON.parse(await body(req));
  if(!Array.isArray(j.redirect_uris)||j.redirect_uris.length!==1||j.redirect_uris[0]!==callback||(j.token_endpoint_auth_method&&j.token_endpoint_auth_method!=="none"))return send(res,400,{error:"invalid_client_metadata"});
  const n=random();return send(res,201,{client_id:n+"."+sign(n),redirect_uris:[callback],token_endpoint_auth_method:"none",grant_types:["authorization_code","refresh_token"],response_types:["code"],scope});
 }
 if(path==="/oauth/authorize"&&req.method==="GET"){
  const q=url.searchParams,client=q.get("client_id"),redirect=q.get("redirect_uri"),challenge=q.get("code_challenge"),state=q.get("state"),aud=q.get("resource")||resource;
  const requested=[...new Set((q.get("scope")||"social.read").trim().split(/\s+/))];
  const checks={client:validClient(client),redirect:redirect===callback,response:q.get("response_type")==="code",pkce:q.get("code_challenge_method")==="S256"&&!!challenge&&/^[\w-]{43}$/.test(challenge),resource:aud===resource,state:!!state&&state.length<=2048,scope:requested.length>0&&requested.every(x=>scope.split(" ").includes(x))};
  if(Object.values(checks).some(x=>!x)){console.log("[oauth-rejected] "+JSON.stringify(Object.keys(checks).filter(k=>!checks[k])));return send(res,400,{error:"invalid_request"});}
  const granted=requested.join(" ");
  const tx=random();put(pending,tx,{client,redirect,challenge,state,aud,granted,exp:Date.now()+300000});
  return form(res,200,'<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Nexora Social</title><style>body{background:#111;color:white;font:16px system-ui;max-width:420px;margin:12vh auto;padding:24px}input,button{box-sizing:border-box;width:100%;padding:14px;margin-top:12px;border-radius:8px;border:1px solid #888}button{background:white;color:black;font-weight:bold}</style><h1>Nexora Social</h1><p>Autorize o ChatGPT a consultar suas integrações Nexora configuradas e publicar conteúdo aprovado. Permissões solicitadas: '+([requested.includes("social.read")?"leitura":"",requested.includes("social.publish")?"publicação mediante aprovação":"",requested.includes("whatsapp.send")?"envio WhatsApp mediante aprovação":""].filter(Boolean).join(", "))+ '.</p><form method="post" action="/oauth/authorize"><input type="hidden" name="tx" value="'+tx+'"><label>Senha de acesso MCP<input type="password" name="password" required autocomplete="current-password"></label><button>Autorizar acesso</button></form></html>');
 }
 if(path==="/oauth/authorize"&&req.method==="POST"){
  if(req.headers.origin && req.headers.origin!=="null" && req.headers.origin!==issuer)return send(res,403,{error:"access_denied"});
  if(req.headers["sec-fetch-site"]==="cross-site")return send(res,403,{error:"access_denied"});
  const q=new URLSearchParams(await body(req)),tx=q.get("tx"),p=get(pending,tx);
  // The unpredictable, short-lived, single-use transaction binds the form to the PKCE request.
  if(!p)return send(res,400,{error:"expired_request"});
  if(Date.now()-windowStart>600000){windowStart=Date.now();failureCount=0;}
  if(failureCount>=10)return send(res,429,{error:"try_again_later"});
  if(!equal(q.get("password")||"",process.env.MCP_ACCESS_TOKEN)){failureCount++;return form(res,403,"<h1>Senha incorreta</h1><p>Volte e tente novamente.</p>");}
  failureCount=0;pending.delete(tx);const code=random();put(codes,hash(code),{...p,exp:Date.now()+180000});
  const dest=new URL(p.redirect);dest.searchParams.set("code",code);dest.searchParams.set("state",p.state);dest.searchParams.set("iss",issuer);
  console.log("[oauth] password accepted; returning callback");
  res.writeHead(303,{Location:dest.toString(),"Cache-Control":"no-store","Referrer-Policy":"no-referrer"});return res.end();
 }
 if(path==="/oauth/token"&&req.method==="POST"){
  const q=new URLSearchParams(await body(req));
  if(q.get("grant_type")==="refresh_token"){
   const t=readCredential(q.get("refresh_token"),"refresh");
   if(!t||q.get("client_id")!==t.client||(q.get("resource")||resource)!==t.aud)return send(res,400,{error:"invalid_grant"});
   const requested=q.get("scope")||t.scope;
   if(!requested.trim()||!requested.trim().split(/\s+/).every(x=>t.scope.split(" ").includes(x)))return send(res,400,{error:"invalid_scope"});
   const response=tokenResponse({client:t.client,aud:t.aud,scope:[...new Set(requested.trim().split(/\s+/))].join(" ")},t.exp);
   if(!response)return send(res,400,{error:"invalid_grant"});
   console.log("[oauth] refresh accepted");return send(res,200,response);
  }
  const key=hash(q.get("code")||""),p=get(codes,key),verifier=q.get("code_verifier")||"";
  if(q.get("grant_type")!=="authorization_code"||!p||!validClient(q.get("client_id"))||q.get("client_id")!==p.client||q.get("redirect_uri")!==p.redirect||(q.get("resource")||resource)!==p.aud||! /^[A-Za-z0-9._~-]{43,128}$/.test(verifier)||!equal(hash(verifier),p.challenge))return send(res,400,{error:"invalid_grant"});
  console.log("[oauth-granted] "+p.granted);codes.delete(key);return send(res,200,tokenResponse({client:p.client,aud:p.aud,scope:p.granted},Date.now()+refreshLifetime*1000));
 }
 return send(res,404,{error:"not_found"});
 }catch{return send(res,400,{error:"invalid_request"});}
}
function oauthAuthorized(req){const h=req.headers.authorization||"";if(!h.startsWith("Bearer "))return false;return readCredential(h.slice(7),"access");}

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

const integrations=[
 {name:"consultar_integracoes",description:"Mostra quais integrações estão configuradas, sem revelar credenciais.",inputSchema:empty},
 {name:"waha_status",description:"Consulta o estado da sessão WAHA existente, sem enviar mensagens.",inputSchema:empty},
 {name:"waha_enviar_texto",description:"Envia uma única mensagem de texto ao número indicado. Execute somente após o usuário aprovar explicitamente o destinatário e o texto. Nunca repita automaticamente após erro.",inputSchema:{type:"object",properties:{phone:{type:"string",pattern:"^[1-9][0-9]{7,14}$"},text:{type:"string",minLength:1,maxLength:2000},confirm:{type:"boolean",const:true}},required:["phone","text","confirm"],additionalProperties:false}},
 {name:"google_listar_arquivos",description:"Lista arquivos do Drive autorizados, somente leitura.",inputSchema:empty},
 {name:"google_listar_agendas",description:"Lista agendas autorizadas, somente leitura.",inputSchema:empty},
 {name:"google_listar_emails",description:"Lista identificadores de mensagens recentes do Gmail autorizado.",inputSchema:empty},
 {name:"google_ler_planilha",description:"Lê um intervalo de uma planilha autorizada.",inputSchema:{type:"object",properties:{spreadsheet_id:{type:"string"},range:{type:"string"}},required:["spreadsheet_id","range"],additionalProperties:false}}
];
const googleReady=()=>!!(process.env.GOOGLE_CLIENT_ID&&process.env.GOOGLE_CLIENT_SECRET&&process.env.GOOGLE_REFRESH_TOKEN);
const wahaReady=()=>!!(process.env.WAHA_API_KEY&&process.env.WAHA_SESSION);
async function integrationJson(url,options={}){
 const response=await fetch(url,{...options,redirect:"error",signal:AbortSignal.timeout(15000)});
 if(!response.ok)throw Error("Integration HTTP "+response.status);
 return response.json();
}

const wahaOrigin="http://waha-nexora.railway.internal:3000";
async function wahaRequest(path,method="GET",data,raw=false){
 if(!wahaReady()||process.env.WAHA_BASE_URL!==wahaOrigin)throw Error("WAHA not configured for private service");
 const headers={"X-Api-Key":process.env.WAHA_API_KEY};
 const options={method,headers,redirect:"error",signal:AbortSignal.timeout(15000)};
 if(data!==undefined){headers["Content-Type"]="application/json";options.body=JSON.stringify(data);}
 const response=await fetch(wahaOrigin+path,options);
 if(!response.ok)throw Error("WAHA HTTP "+response.status);
 return raw?response:response.json();
}
const recentWahaSends=new Map();
async function sendWahaText(args){
 if(args.confirm!==true||typeof args.phone!=="string"||!/^[1-9][0-9]{7,14}$/.test(args.phone)||typeof args.text!=="string"||!args.text.trim()||args.text.length>2000)throw Error("Invalid WhatsApp message");
 const session=process.env.WAHA_SESSION;
 if(session!=="default")throw Error("WAHA session not configured");
 const status=await wahaRequest("/api/sessions/default");
 if(status.status!=="WORKING")throw Error("WAHA session not working");
 const contact=await wahaRequest("/api/contacts/check-exists?"+new URLSearchParams({phone:args.phone,session}));
 if(contact.numberExists!==true||typeof contact.chatId!=="string"||!/^\d+@(c\.us|lid)$/.test(contact.chatId))throw Error("WAHA recipient not resolved");
 const chatId=contact.chatId;
 const key=hash(chatId+"\n"+args.text);
 if(get(recentWahaSends,key))throw Error("Duplicate or uncertain send; review WhatsApp before retrying");
 put(recentWahaSends,key,{exp:Date.now()+600000});
 const result=await wahaRequest("/api/sendText","POST",{session,chatId,text:args.text});
 if(!result?.id)throw Error("WAHA send outcome uncertain");
 console.log("[waha-send] accepted");
 return {ok:true,status:"accepted",id:typeof result.id==="string"?result.id:result.id._serialized||null};
}
const panelSessions=new Map(), panelLoginChallenges=new Map();
const panelCookie="__Host-nexora_wa";
function panelAuth(req){const m=(req.headers.cookie||"").match(/(?:^|;\s*)__Host-nexora_wa=([A-Za-z0-9_-]{43})(?:;|$)/);return m?get(panelSessions,hash(m[1])):null;}
let panelFailures=0,panelWindow=0;
function panelPage(res,status,content){return form(res,status,'<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>WhatsApp · Nexora</title><style>body{background:#111;color:#fff;font:16px system-ui;max-width:420px;margin:8vh auto;padding:24px}h1{font-size:26px}p{line-height:1.5;color:#bbb}input,button,a{box-sizing:border-box;display:block;width:100%;padding:14px;margin:12px 0;border-radius:8px;border:1px solid #888}button,a{background:#fff;color:#111;text-align:center;font-weight:600;text-decoration:none}img{max-width:100%;background:white;padding:8px}</style><h1>Nexora · WhatsApp</h1>'+content+'</html>');}
async function wahaPanel(req,res,path){
 try{
 if(!configured())return send(res,503,{error:"Configuration pending"});
 if(req.method==="POST"&&((req.headers.origin&&req.headers.origin!=="null"&&req.headers.origin!==issuer)||req.headers["sec-fetch-site"]==="cross-site"))return send(res,403,{error:"access_denied"});
 if(path==="/whatsapp/login"&&req.method==="POST"){
  if(Date.now()-panelWindow>600000){panelWindow=Date.now();panelFailures=0;}
  if(panelFailures>=10)return send(res,429,{error:"try_again_later"});
  const q=new URLSearchParams(await body(req));
  const challenge=q.get("challenge");
  if(!get(panelLoginChallenges,challenge))return panelPage(res,403,'<p>Solicitação expirada. Abra o painel novamente.</p><a href="/whatsapp">Voltar</a>');
  panelLoginChallenges.delete(challenge);
  if(!equal(q.get("password")||"",process.env.MCP_ACCESS_TOKEN)){panelFailures++;return panelPage(res,403,'<p>Senha incorreta.</p><a href="/whatsapp">Voltar</a>');}
  panelFailures=0;const key=random();put(panelSessions,hash(key),{csrf:random(),exp:Date.now()+900000});
  res.writeHead(303,{Location:"/whatsapp","Set-Cookie":panelCookie+"="+key+"; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=900","Cache-Control":"no-store"});return res.end();
 }
 const auth=panelAuth(req);
 if(!auth){
  if(path!=="/whatsapp"||req.method!=="GET")return send(res,401,{error:"Unauthorized"});
  const challenge=random();put(panelLoginChallenges,challenge,{exp:Date.now()+300000});
  return panelPage(res,200,'<p>Entre com a senha do MCP para vincular seu WhatsApp.</p><form method="post" action="/whatsapp/login"><input type="hidden" name="challenge" value="'+challenge+'"><label>Senha<input type="password" name="password" required autocomplete="current-password"></label><button>Entrar</button></form>');
 }
 const session=process.env.WAHA_SESSION;
 if(session!=="default")return panelPage(res,503,'<p>Sessão privada não configurada.</p>');
 if(path==="/whatsapp/start"&&req.method==="POST"){
  const q=new URLSearchParams(await body(req));if(!equal(q.get("csrf")||"",auth.csrf))return send(res,403,{error:"access_denied"});
  let status;try{status=await wahaRequest("/api/sessions/default");}catch(e){if(e.message!=="WAHA HTTP 404")throw e;}
  if(!status)await wahaRequest("/api/sessions","POST",{name:"default",start:true});
  else if(status.status==="STOPPED"||status.status==="FAILED")await wahaRequest("/api/sessions/default/start","POST",{});
  res.writeHead(303,{Location:"/whatsapp","Cache-Control":"no-store"});return res.end();
 }
 if(path==="/whatsapp/send"&&req.method==="POST"){
  const q=new URLSearchParams(await body(req));
  if(!equal(q.get("csrf")||"",auth.csrf))return send(res,403,{error:"access_denied"});
  auth.csrf=random();
  try{
   await sendWahaText({phone:q.get("phone"),text:q.get("message"),confirm:q.get("confirm")==="yes"});
   return panelPage(res,200,'<p>Mensagem aceita pelo WAHA. Confira o recebimento no WhatsApp.</p><a href="/whatsapp">Voltar</a>');
  }catch(e){
   console.log("[waha-send] "+(/^WAHA HTTP \d+$/.test(e.message)?e.message:"not confirmed"));
   return panelPage(res,400,'<p>Envio não confirmado. Confira o WhatsApp antes de tentar novamente.</p><a href="/whatsapp">Voltar</a>');
  }
 }
 if(path==="/whatsapp/qr"&&req.method==="GET"){
  const status=await wahaRequest("/api/sessions/default");
  if(status.status!=="SCAN_QR_CODE")return send(res,409,{error:"QR not ready"});
  const response=await wahaRequest("/api/default/auth/qr?format=image","GET",undefined,true);
  if(!(response.headers.get("content-type")||"").startsWith("image/png"))return send(res,502,{error:"Unexpected QR format"});
  const bytes=Buffer.from(await response.arrayBuffer());if(bytes.length>1000000)return send(res,502,{error:"QR too large"});
  res.writeHead(200,{"Content-Type":"image/png","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"});return res.end(bytes);
 }
 if(path==="/whatsapp"&&req.method==="GET"){
  let status="NOT_CREATED";try{status=(await wahaRequest("/api/sessions/default")).status;}catch(e){if(e.message!=="WAHA HTTP 404")throw e;}
  const known=["NOT_CREATED","STOPPED","FAILED","STARTING","SCAN_QR_CODE","WORKING"];if(!known.includes(status))status="UNKNOWN";
  const start='<form method="post" action="/whatsapp/start"><input type="hidden" name="csrf" value="'+auth.csrf+'"><button>Iniciar sessão / gerar QR</button></form>';
  return panelPage(res,200,'<p>Status: <strong>'+status+'</strong></p>'+(status==="WORKING"?'<p>WhatsApp conectado.</p><form method="post" action="/whatsapp/send"><input type="hidden" name="csrf" value="'+auth.csrf+'"><label>Número com DDI e DDD<input name="phone" inputmode="numeric" pattern="[1-9][0-9]{7,14}" required placeholder="55..."></label><label>Mensagem<textarea name="message" maxlength="2000" required rows="4" style="box-sizing:border-box;width:100%;margin:12px 0;padding:12px"></textarea></label><label><input style="width:auto;display:inline" type="checkbox" name="confirm" value="yes" required> Confirmo este destinatário e texto</label><button>Enviar mensagem</button></form>':status==="SCAN_QR_CODE"?'<img src="/whatsapp/qr" alt="QR Code do WhatsApp"><p>No celular: WhatsApp → Aparelhos conectados → Conectar aparelho.</p>':["NOT_CREATED","STOPPED","FAILED"].includes(status)?start:'<p>Aguarde a inicialização.</p>')+'<a href="/whatsapp">Atualizar status / QR</a>');
 }
 return send(res,404,{error:"Not found"});
 }catch(e){console.log("[waha-panel] "+(/^WAHA HTTP \d+$/.test(e.message)?e.message:"connection or request failed"));return panelPage(res,502,'<p>WAHA indisponível. Aguarde e atualize a página.</p><a href="/whatsapp">Voltar</a>');}
}

async function googleToken(){
 if(!googleReady())throw Error("Google not configured");
 const result=await integrationJson("https://oauth2.googleapis.com/token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({grant_type:"refresh_token",client_id:process.env.GOOGLE_CLIENT_ID,client_secret:process.env.GOOGLE_CLIENT_SECRET,refresh_token:process.env.GOOGLE_REFRESH_TOKEN})});
 if(typeof result.access_token!=="string")throw Error("Google token unavailable");
 return result.access_token;
}
async function runIntegration(name,args){
 if(name==="consultar_integracoes")return {meta:!!process.env.META_ACCESS_TOKEN,google:googleReady(),waha:wahaReady(),mode:"read_publish"};
 if(name==="waha_enviar_texto")return sendWahaText(args);
 if(name==="waha_status"){
  if(!wahaReady())throw Error("WAHA not configured");
  const session=process.env.WAHA_SESSION;
  if(!/^[\w.-]{1,80}$/.test(session))throw Error("Invalid session");
  const result=await wahaRequest("/api/sessions/"+encodeURIComponent(session));
  return {name:result.name,status:result.status};
 }
 let url;
 if(name==="google_listar_arquivos")url="https://www.googleapis.com/drive/v3/files?pageSize=20&fields=nextPageToken,files(id,name,mimeType,modifiedTime)&q=trashed%20%3D%20false";
 else if(name==="google_listar_agendas")url="https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=20";
 else if(name==="google_listar_emails")url="https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=20";
 else if(name==="google_ler_planilha"){
  if(typeof args.spreadsheet_id!=="string"||!/^[\w-]{10,200}$/.test(args.spreadsheet_id)||typeof args.range!=="string"||args.range.length>150)throw Error("Invalid range");
  url="https://sheets.googleapis.com/v4/spreadsheets/"+encodeURIComponent(args.spreadsheet_id)+"/values/"+encodeURIComponent(args.range);
 }else throw Error("Unknown integration");
 return integrationJson(url,{headers:{Authorization:"Bearer "+await googleToken()}});
}


const drafts=new Map();
const publishingNames=new Set(["preparar_publicacao","publicar_conteudo","consultar_processamento"]);
const draftSchema={type:"object",properties:{draft_id:{type:"string",pattern:"^[A-Za-z0-9_-]{43}$"}},required:["draft_id"],additionalProperties:false};
const publishingTools=[
{name:"preparar_publicacao",description:"Prepara uma prévia sem publicar. Mostre a conta, mídia e legenda ao usuário e peça aprovação explícita antes de publicar.",inputSchema:{type:"object",properties:{account_id:{type:"string",pattern:"^[0-9]+$"},platform:{type:"string",enum:["instagram","facebook"]},format:{type:"string",enum:["image","carousel","reel","text"]},caption:{type:"string",maxLength:2200},media_urls:{type:"array",maxItems:10,items:{type:"string",format:"uri"}}},required:["account_id","platform","format","caption","media_urls"],additionalProperties:false}},
{name:"consultar_processamento",description:"Consulta o estado de um rascunho ou contêiner preparado pelo MCP.",inputSchema:draftSchema},
{name:"publicar_conteudo",description:"Publica o rascunho aprovado. Chame somente após aprovação explícita do usuário para a conta, legenda e mídia exibidas. Não repita automaticamente se houver erro.",inputSchema:{...draftSchema,properties:{...draftSchema.properties,confirm:{type:"boolean",const:true}},required:["draft_id","confirm"]}}
];
function safeMedia(value){
 if(typeof value!=="string"||value.length>2048)throw Error("URL inválida");
 const u=new URL(value);
 if(u.protocol!=="https:"||u.username||u.password||u.port||!u.hostname.includes(".")||/^\d|^\[/.test(u.hostname)||/\.(local|internal|localhost|lan|test)$/.test(u.hostname))throw Error("URL HTTPS pública necessária");
 return u.href;
}
async function pageToken(pageId){
 const data=await graph(pageId,{fields:"access_token"});
 if(!data.access_token)throw Error("Token da página indisponível");
 return data.access_token;
}
async function writeGraph(path,params,token,method="POST"){
 const url=new URL("https://graph.facebook.com/"+version+"/"+path);
 const options={method,headers:{Authorization:"Bearer "+token},signal:AbortSignal.timeout(20000),redirect:"error"};
 if(method==="GET"){for(const [k,v] of Object.entries(params))url.searchParams.set(k,String(v));}
 else options.body=new URLSearchParams(Object.entries(params).map(([k,v])=>[k,String(v)]));
 const response=await fetch(url,options), j=await response.json();
 if(!response.ok||j.error)throw Error("Meta API: HTTP "+response.status+" code "+(Number(j.error?.code)||0));
 return j;
}
async function runPublishing(name,args){
 if(name==="preparar_publicacao"){
  const {account_id,platform,format,caption,media_urls}=args;
  if(typeof account_id!=="string"||!/^\d+$/.test(account_id)||!["instagram","facebook"].includes(platform)||!["image","carousel","reel","text"].includes(format)||typeof caption!=="string"||caption.length>2200||!Array.isArray(media_urls))throw Error("Dados inválidos");
  const urls=media_urls.map(safeMedia);
  if(format==="text"?(platform!=="facebook"||urls.length!==0||!caption.trim()):format==="carousel"?(platform!=="instagram"||urls.length<2||urls.length>10):urls.length!==1)throw Error("Formato ou quantidade inválida");
  if(platform==="facebook"&&format==="reel")throw Error("Reels Facebook ainda não habilitados");
  const page=(await pages()).find(p=>platform==="instagram"?p.instagram_business_account?.id===account_id:p.id===account_id);
  if(!page)throw Error("Conta não autorizada");
  const draft_id=random(), d={account_id,platform,format,caption,media_urls:urls,page_id:page.id,account:platform==="instagram"?page.instagram_business_account.username:page.name,state:"preview",exp:Date.now()+3600000};
  put(drafts,draft_id,d);return {draft_id,...d,requires_approval:true};
 }
 const d=get(drafts,args.draft_id);if(!d)throw Error("Rascunho expirado ou inexistente");
 if(name==="consultar_processamento"){
  if(d.container&&d.state==="processing"){const token=await pageToken(d.page_id);const status=await writeGraph(d.container,{fields:"status_code"},token,"GET");return {draft_id:args.draft_id,state:d.state,...status};}
  return {draft_id:args.draft_id,state:d.state,published_id:d.published_id||null};
 }
 if(args.confirm!==true)throw Error("Aprovação obrigatória");
 if(!["preview","processing"].includes(d.state))throw Error("Rascunho já utilizado ou requer revisão");
 if(!(await pages()).some(p=>p.id===d.page_id&&(d.platform==="facebook"?p.id===d.account_id:p.instagram_business_account?.id===d.account_id)))throw Error("Conta não autorizada");
 const token=await pageToken(d.page_id);
 if(!["preview","processing"].includes(d.state))throw Error("Operação em andamento");
 d.state="busy";
 try{
  let result;
  if(d.platform==="instagram"){
   const create=async p=>{const r=await writeGraph(d.account_id+"/media",p,token);if(!r.id)throw Error("Contêiner indisponível");return r.id;};
   if(!d.container){
    if(d.format==="carousel"){const children=[];for(const image_url of d.media_urls)children.push(await create({image_url,is_carousel_item:true}));d.container=await create({media_type:"CAROUSEL",children:children.join(","),caption:d.caption});}
    else d.container=await create(d.format==="reel"?{media_type:"REELS",video_url:d.media_urls[0],caption:d.caption,share_to_feed:true}:{image_url:d.media_urls[0],caption:d.caption});
   }
   const status=await writeGraph(d.container,{fields:"status_code"},token,"GET");
   if(status.status_code==="IN_PROGRESS"){d.state="processing";return {state:d.state,draft_id:args.draft_id,notice:"Consulte o processamento antes de finalizar o mesmo rascunho."};}
   if(status.status_code!=="FINISHED")throw Error("Contêiner não está pronto");
   result=await writeGraph(d.account_id+"/media_publish",{creation_id:d.container},token);
  }else result=await writeGraph(d.page_id+(d.format==="text"?"/feed":"/photos"),d.format==="text"?{message:d.caption}:{url:d.media_urls[0],caption:d.caption,published:true},token);
  if(!result.id&&!result.post_id)throw Error("Resultado sem identificador");
  d.state="published";d.published_id=result.post_id||result.id;return {state:d.state,id:d.published_id,account:d.account};
 }catch(e){d.state="review_required";throw e;}
}

 tools.push(...integrations,...publishingTools);
async function run(name,args){
 if(publishingNames.has(name))return runPublishing(name,args);
 if(integrations.some(t=>t.name===name))return runIntegration(name,args);
 if(name==="consultar_status"){await graph("me",{fields:"id"});return {ok:true,meta:true,mode:"read_publish"};}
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
 const url=new URL(req.url,issuer); const path=url.pathname;
 if(path==="/whatsapp"||path.startsWith("/whatsapp/"))return wahaPanel(req,res,path);
 if(path.startsWith("/.well-known/")||path.startsWith("/oauth/"))return oauth(req,res,url);
 if(path==="/health"&&req.method==="GET")return send(res,200,{ok:true,service:"nexora-social-mcp",configured:configured()});
 if(path!=="/api/mcp"&&path!=="/mcp")return send(res,404,{error:"Not found"});
 if(!configured())return send(res,503,{error:"Configuration pending"});
 const auth=oauthAuthorized(req);
 if(!auth){res.setHeader("WWW-Authenticate",`Bearer resource_metadata="${metadata}", scope="${scope}"`);return send(res,401,{error:"Unauthorized"});}
 if(req.method!=="POST"){res.setHeader("Allow","POST");return send(res,405,{error:"Method not allowed"});}
 const requiredScopes=t=>t.name==="waha_enviar_texto"?["whatsapp.send"]:publishingNames.has(t.name)&&t.name!=="consultar_processamento"?["social.publish"]:["social.read"];
 const permitted=t=>requiredScopes(t).every(x=>auth.scope.split(" ").includes(x));
 let id=null;
 try{
  let raw="";for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>1000000)return send(res,413,{error:"Payload too large"});}
  const body=JSON.parse(raw);id=body.id??null;
  if(body.jsonrpc!=="2.0"||typeof body.method!=="string")return send(res,400,{jsonrpc:"2.0",id,error:{code:-32600,message:"Invalid request"}});
  if(body.id===undefined){res.writeHead(202);return res.end();}
  let result;
  switch(body.method){
   case "initialize":result={protocolVersion:["2025-03-26","2025-06-18","2025-11-25"].includes(body.params?.protocolVersion)?body.params.protocolVersion:"2025-03-26",capabilities:{tools:{}},serverInfo:{name:"nexora-social-mcp",version:"1.2.1"}};break;
   case "ping":result={};break;
   case "tools/list":result={tools:tools.map(t=>({...t,annotations:{readOnlyHint:t.name!=="waha_enviar_texto"&&(!publishingNames.has(t.name)||t.name==="consultar_processamento"),destructiveHint:t.name==="publicar_conteudo",idempotentHint:t.name!=="waha_enviar_texto"&&(!publishingNames.has(t.name)||t.name==="consultar_processamento"),openWorldHint:true},securitySchemes:[{type:"oauth2",scopes:requiredScopes(t)}],_meta:{securitySchemes:[{type:"oauth2",scopes:requiredScopes(t)}]}}))};break;
   case "tools/call":{
    const name=body.params?.name;
    const target=tools.find(t=>t.name===name);
    if(!target)return send(res,200,{jsonrpc:"2.0",id,error:{code:-32602,message:"Unknown tool"}});
    if(!permitted(target)){
     const needed=requiredScopes(target).join(" ");
     res.setHeader("WWW-Authenticate",`Bearer error="insufficient_scope", resource_metadata="${metadata}", scope="${needed}"`);
     return send(res,200,{jsonrpc:"2.0",id,result:{isError:true,content:[{type:"text",text:"Autorização adicional necessária para esta ferramenta. Nenhuma ação executada."}],_meta:{"mcp/www_authenticate":[`Bearer error="insufficient_scope", resource_metadata="${metadata}", scope="${needed}"`]}}});
    }
    try{const value=await run(name,body.params?.arguments||{});result={content:[{type:"text",text:JSON.stringify(value)}]};}
    catch(e){result={isError:true,content:[{type:"text",text:"Operação falhou: "+(String(e.message).startsWith("Meta API:")?e.message:"Verifique os dados, a conta, o estado do rascunho e a conexão. Não repita publicações automaticamente.")}]};}break;
   }
   default:return send(res,200,{jsonrpc:"2.0",id,error:{code:-32601,message:"Method not found"}});
  }
  return send(res,200,{jsonrpc:"2.0",id,result});
 }catch{return send(res,400,{jsonrpc:"2.0",id,error:{code:-32700,message:"Invalid request"}});}
}).listen(Number(process.env.PORT||8080),"0.0.0.0",async()=>{
 if(!configured())return;
 try{
  const [p,a]=await Promise.all([pages(),graph("me/adaccounts",{fields:"id,name",limit:100})]);
  console.log("[mcp-ready] "+JSON.stringify({oauth:true,tools:tools.length,pages:p.map(x=>({name:x.name,instagram:x.instagram_business_account?.username})),ads:(a.data||[]).map(x=>x.name)}));
 }catch{console.log("[mcp-ready] Meta check failed");}
 try{const result=await runIntegration("waha_status",{});console.log("[waha-check] "+JSON.stringify({ok:true,status:result.status}));}catch(e){console.log("[waha-check] "+JSON.stringify({ok:false,reason:/^(WAHA HTTP \d+|Integration HTTP \d+|WAHA (not configured|invalid base URL|private network across projects|public HTTPS host needs verification|DNS lookup failed|connection refused|request timeout|network or TLS failure)|Invalid session)$/.test(e.message)?e.message:"WAHA configuration or connection unavailable"}));}
});
