import { randomUUID, timingSafeEqual } from 'node:crypto';
import catalog from './catalog.json' with {type:'json'};
const MAX_INPUT=32768, MAX_UPSTREAM=1048576, MAX_ROWS=100;
const MAX_FILE=1024*1024, MAX_BASE64=4*Math.ceil(MAX_FILE/3);
export const DEFAULT_BINARY_UPLOAD_BYTES = 1_000_000_000;
const BINARY_UPLOAD_TIMEOUT_MS = 30 * 60 * 1000;
const WRITE_METHODS=new Set(['POST','PUT','PATCH','DELETE']);
const account=env=>env.APPFOLIO_ACCOUNT_MODE==='production'?'production':env.APPFOLIO_ACCOUNT_MODE==='practice'?'Practice':null;
const writesEnabled=env=>env.APPFOLIO_ENABLE_WRITES===true&&account(env)!==null;
const confirmation={type:'boolean',description:'True only after explicit approval for this exact AppFolio change in the selected environment.'};
const own=(o,k)=>Object.prototype.hasOwnProperty.call(o,k);
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
function fail(){throw Error('Request refused by hosted policy');}
const WRITE_APPROVAL_ERROR='AppFolio writes require explicit approval for the exact environment, operation and payload.';
function refusedWrite(){throw Error(WRITE_APPROVAL_ERROR);}
function boundedValue(x,depth=0){
 if(depth>5)fail();
 if(typeof x==='string'&&x.length>2048)fail();
 if(Array.isArray(x)){if(x.length>100)fail();for(const y of x)boundedValue(y,depth+1);}
 else if(object(x)){if(Object.keys(x).length>50)fail();for(const[k,v]of Object.entries(x)){if(!/^[a-zA-Z0-9_\[\]-]{1,100}$/.test(k)||['__proto__','prototype','constructor'].includes(k))fail();boundedValue(v,depth+1);}}
 else if(!['string','number','boolean'].includes(typeof x)&&x!==null)fail();
}
export async function limitedText(stream,max){
 if(!stream)return '';const reader=stream.getReader();let size=0;const chunks=[];
 try{while(true){const{done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>max)fail();chunks.push(value);}}finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
 const out=new Uint8Array(size);let offset=0;for(const c of chunks){out.set(c,offset);offset+=c.length;}return new TextDecoder().decode(out);
}
const string={type:'string',maxLength:200}, record={type:'object',maxProperties:50};
const defs=[
 ['list_reports',{category:string}],['describe_report',{report_name:string},['report_name']],
 ['run_report',{report_name:string,filters:record,columns:{type:'array',maxItems:100,items:string},page:{type:'integer',minimum:1,maximum:10000},limit:{type:'integer',minimum:1,maximum:100},paginate_results:{type:'boolean'}},['report_name']],
 ['list_endpoints',{category:string,resource:string,method:string,reads_only:{type:'boolean'}}],
 ['describe_endpoint',{operation_id:string},['operation_id']],
 ['call_endpoint',{operation_id:string,path_params:record,filters:record,query:record,page:{type:'object',properties:{number:{type:'integer'},size:{type:'integer'}},additionalProperties:false},paginate_results:{type:'boolean'},body:{},file:{}},['operation_id']]
];
export const tools=defs.map(([name,properties,required=[]])=>({name,description:`AppFolio ${name}; hosted read-only. Database writes and uploads are refused; execution is a single bounded page (maximum 100 rows).`,inputSchema:{type:'object',properties,required,additionalProperties:false},annotations:{readOnlyHint:true,destructiveHint:false}}));
function advertisedTools(env){
 if(!writesEnabled(env))return tools;
 return tools.map(t=>t.name==='call_endpoint'?{
  ...t,description:`Call an AppFolio ${account(env)} database endpoint. Reads return one bounded page. Writes require explicit prior approval and authorization_confirmed=true. Multipart uploads take inline base64 (maximum 1 MiB decoded).`,
  inputSchema:{...t.inputSchema,properties:{...t.inputSchema.properties,authorization_confirmed:confirmation,file:{type:'object',properties:{filename:string,content_type:string,base64:{type:'string',maxLength:MAX_BASE64}},required:['filename','base64'],additionalProperties:false}}},
  annotations:{readOnlyHint:false,destructiveHint:true,idempotentHint:false,openWorldHint:true}
 }:{...t,description:`AppFolio ${t.name}; hosted ${account(env)}. Catalog and report tools are read-only.`});
}
function basic(id,secret){if(!id||!secret)throw Error('Account credentials unavailable');return `Basic ${btoa(`${id}:${secret}`)}`;}
function integer(x,fallback,max){const v=x??fallback;if(!Number.isInteger(v)||v<1||v>max)fail();return v;}
// All upstream requests pass through this independent method + path + origin gate.
export function checkUpstream(url,method,env){
 const u=new URL(url);if(u.protocol!=='https:'||u.username||u.password||u.hash)fail();
 if(u.origin==='https://api.appfolio.com'){
  const ok=Object.values(catalog.endpointSpecs).some(s=>{
   if(s.method!==method)return false;
   const permitted=method==='GET'&&!s.writeOperation||writesEnabled(env)&&WRITE_METHODS.has(method)&&s.writeOperation&&!u.search;
   const pattern=s.path.split(/(\{[^}]+\})/).map(part=>part.startsWith('{')?'[a-zA-Z0-9_-]+':part.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('');
   return permitted&&new RegExp('^/api/v0'+pattern+'$').test(u.pathname);
  });if(ok)return;
 }
 if(method==='POST'&&/^[a-z0-9-]+$/.test(env.APPFOLIO_VHOST||'')&&u.origin===`https://${env.APPFOLIO_VHOST}.appfolio.com`&&!u.search){
  if(Object.keys(catalog.reportSpecs).some(s=>u.pathname===`/api/v2/reports/${s}.json`))return;
 }fail();
}
export async function upstream(url,method,headers,body,env,fetcher=fetch,{binary=false,signal}={}){
 checkUpstream(url,method,env);
 const timeout=AbortSignal.timeout(binary?BINARY_UPLOAD_TIMEOUT_MS:20000);
 const r=await fetcher(url,{
  method,headers,body:binary||body===undefined||body instanceof FormData?body:JSON.stringify(body),
  redirect:'manual',signal:signal?AbortSignal.any([signal,timeout]):timeout,
  ...(binary?{duplex:'half'}:{})
 });
 if(!r.ok){await r.body?.cancel();throw Error(`AppFolio upstream status ${r.status}`);}
 const text=await limitedText(r.body,MAX_UPSTREAM);
 const d=text?JSON.parse(text):null;
 const rows=Array.isArray(d)?d:Array.isArray(d?.data)?d.data:Array.isArray(d?.results)?d.results:undefined;
 if(rows&&rows.length>MAX_ROWS)throw Error('Upstream response exceeded hosted row limit');
 return d;
}
function multipartFields(spec,body,file){
 if(body!==undefined&&!object(body)||!object(file))fail();
 const {filename,content_type='application/octet-stream'}=file;
 if(typeof filename!=='string'||!/^[^\\/\x00-\x1f\x7f]{1,200}$/.test(filename)||filename==='.'||filename==='..')fail();
 if(typeof content_type!=='string'||!/^[-+.a-zA-Z0-9]+\/[-+.a-zA-Z0-9]+$/.test(content_type)||content_type.length>200)fail();
 const field=spec.requestBody.fileField??'File';
 const fields=Object.entries(body??{});
 for(const [key,value] of fields){
  if(key===field||value===null||typeof value==='object')fail();
 }
 return {field,fields,filename,content_type};
}

function streamMultipart({field,fields,filename,content_type},{stream,length}){
 const boundary=`appfolio-${randomUUID()}`;
 const quotedName=filename.replaceAll('"','%22');
 const prefix=Buffer.from(
  fields.map(([key,value])=>`--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`).join('')+
  `--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${quotedName}"\r\nContent-Type: ${content_type}\r\n\r\n`
 );
 const suffix=Buffer.from(`\r\n--${boundary}--\r\n`);
 async function* parts(){
  yield prefix;
  let received=0;
  for await(const chunk of stream){
   received+=chunk.byteLength;
   if(received>length)throw Error('Upload length mismatch');
   yield chunk;
  }
  if(received!==length)throw Error('Upload length mismatch');
  yield suffix;
 }
 return {
  headers:{'Content-Type':`multipart/form-data; boundary=${boundary}`,'Content-Length':String(prefix.length+length+suffix.length)},
  body:parts()
 };
}

export async function execute(name,a,env,fetcher=fetch,binary){
 const def=advertisedTools(env).find(t=>t.name===name);if(!def||!object(a))fail();
 if(Object.keys(a).some(k=>!own(def.inputSchema.properties,k))||def.inputSchema.required.some(k=>!own(a,k)))fail();
 const {file,...args}=a;
 boundedValue(args);
 if(name==='list_reports')return {...catalog.reports,reports:catalog.reports.reports.filter(r=>!a.category||r.category.toLowerCase()===String(a.category).toLowerCase())};
 if(name==='describe_report'){if(!own(catalog.reportSpecs,a.report_name))fail();return catalog.reportSpecs[a.report_name];}
 if(name==='list_endpoints')return {...catalog.database,endpoints:catalog.database.endpoints.filter(e=>(!a.category||e.category.toLowerCase()===String(a.category).toLowerCase())&&(!a.resource||e.resource===a.resource)&&(!a.method||e.method===a.method.toUpperCase())&&(!a.reads_only||e.method==='GET'&&!e.writeOperation))};
 if(name==='describe_endpoint'){if(!own(catalog.endpointSpecs,a.operation_id))fail();const s=catalog.endpointSpecs[a.operation_id];return {...s,hosted_read_only:!writesEnabled(env),authorization_required:Boolean(writesEnabled(env)&&s.writeOperation)};}
 if(name==='call_endpoint'){
  if(!own(catalog.endpointSpecs,a.operation_id))fail();const s=catalog.endpointSpecs[a.operation_id];
  const write=s.writeOperation&&WRITE_METHODS.has(s.method);
  if(binary&&(!write||s.requestBody?.contentType!=='multipart/form-data'))fail();
  if(write){
   if(!writesEnabled(env))fail();
   if(a.authorization_confirmed!==true)refusedWrite();
   if(a.filters!==undefined||a.query!==undefined||a.page!==undefined||a.paginate_results!==undefined)fail();
  }else if(s.method!=='GET'||s.writeOperation||a.body!==undefined||file!==undefined||a.paginate_results===true||a.authorization_confirmed!==undefined)fail();
  const p=a.path_params??{};if(!object(p))fail();const names=(s.pathParams??[]).map(p=>p.name);if(Object.keys(p).some(k=>!names.includes(k)))fail();
  const path=s.path.replace(/\{([^}]+)\}/g,(_,k)=>{const v=String(p[k]??'');if(!/^[a-zA-Z0-9_-]{1,128}$/.test(v))fail();return v;});
  const u=new URL(`https://api.appfolio.com/api/v0${path}`);
  if(!env.APPFOLIO_DB_DEVELOPER_ID)throw Error('Account credentials unavailable');
  const headers={Authorization:basic(env.APPFOLIO_DB_CLIENT_ID,env.APPFOLIO_DB_CLIENT_SECRET),'X-AppFolio-Developer-ID':env.APPFOLIO_DB_DEVELOPER_ID};
  if(write){
   let body=a.body;
   if(s.requestBody?.contentType==='multipart/form-data'){
    const {field,fields,filename,content_type}=multipartFields(s,body,file);
    const allowedFileKeys=binary?['filename','content_type']:['filename','content_type','base64'];
    if(Object.keys(file).some(k=>!allowedFileKeys.includes(k)))fail();
    if(binary){
     const multipart=streamMultipart({field,fields,filename,content_type},binary);
     Object.assign(headers,multipart.headers);
     const result=await upstream(u.href,s.method,headers,multipart.body,env,fetcher,{binary:true,signal:binary.signal});
     return {operation_id:s.operationId,method:s.method,result};
    }
    const {base64}=file;
    if(typeof base64!=='string'||!base64.length||base64.length>MAX_BASE64||!/^[A-Za-z0-9+/]+={0,2}$/.test(base64))fail();
    const bytes=Buffer.from(base64,'base64');
    if(!bytes.length||bytes.length>MAX_FILE||bytes.toString('base64')!==base64)fail();
    const form=new FormData();
    for(const [key,value] of fields)form.append(key,String(value));
    form.append(field,new Blob([bytes],{type:content_type}),filename);
    body=form;
   }else{
    if(file!==undefined||body===undefined&&s.requestBody?.required)fail();
    if(body!==undefined)headers['Content-Type']='application/json';
   }
   const result=await upstream(u.href,s.method,headers,body,env,fetcher);
   return {operation_id:s.operationId,method:s.method,result};
  }
  if(a.filters!==undefined&&!object(a.filters))fail();for(const[k,v]of Object.entries(a.filters??{})){if(!/^[a-zA-Z0-9_]{1,100}$/.test(k))fail();if(object(v)||Array.isArray(v)&&v.some(x=>object(x)||Array.isArray(x)))fail();u.searchParams.set(`filters[${k}]`,Array.isArray(v)?v.join(','):String(v));}
  // Raw query is deliberately closed: no duplicate pagination, method overrides, or routes.
  if(a.query!==undefined&&(!object(a.query)||Object.keys(a.query).length))fail();
  if(a.page!==undefined&&(!object(a.page)||Object.keys(a.page).some(k=>!['number','size'].includes(k))))fail();
  u.searchParams.set('page[number]',String(integer(a.page?.number,1,10000)));u.searchParams.set('page[size]',String(integer(a.page?.size,10,MAX_ROWS)));
  const result=await upstream(u.href,'GET',headers,undefined,env,fetcher);
  return {operation_id:s.operationId,method:'GET',result,bounded_single_page:true};
 }
 if(name==='run_report'){
  if(!own(catalog.reportSpecs,a.report_name)||a.paginate_results===false)fail();const s=catalog.reportSpecs[a.report_name];
  if(a.filters!==undefined&&!object(a.filters))fail();const body={...(a.filters??{})};
  const allowed=s.parameters.map(p=>p.name);if(Object.keys(body).some(k=>!allowed.includes(k)||['limit','page','paginate_results','columns'].includes(k)))fail();
  if(s.requiredFilters.some(k=>body[k]===undefined||body[k]===null||body[k]===''))fail();
  body.paginate_results=true;body.page=integer(a.page,1,10000);body.limit=integer(a.limit,10,MAX_ROWS);
  if(a.columns!==undefined){if(!Array.isArray(a.columns)||a.columns.some(c=>typeof c!=='string'||!s.responseColumns.includes(c)))fail();body.columns=a.columns;}
  const result=await upstream(`https://${env.APPFOLIO_VHOST}.appfolio.com/api/v2/reports/${s.slug}.json`,'POST',{'Content-Type':'application/json',Authorization:basic(env.APPFOLIO_CLIENT_ID,env.APPFOLIO_CLIENT_SECRET)},body,env,fetcher);
  return {report_name:s.slug,result,bounded_single_page:true};
 }fail();
}
const json=(v,status=200)=>new Response(JSON.stringify(v),{status,headers:{'content-type':'application/json','cache-control':'no-store'}});
export function binaryUploadLimit(value=DEFAULT_BINARY_UPLOAD_BYTES){
 const limit=typeof value==='string'&&/^[1-9][0-9]*$/.test(value)?Number(value):value;
 if(!Number.isSafeInteger(limit)||limit<1||limit>Number.MAX_SAFE_INTEGER-MAX_INPUT){
  throw Error('APPFOLIO_MAX_BINARY_UPLOAD_BYTES must be a positive whole number of bytes');
 }
 return limit;
}
let uploading=false;
async function binaryUpload(req,env,fetcher,stream,maxBytes){
 if(!writesEnabled(env))return json({error:'Not found'},404);
 if(req.headers.get('content-type')!=='application/octet-stream')return json({error:'Expected application/octet-stream'},415);
 const size=req.headers.get('content-length')??'';
 if(!/^[1-9][0-9]*$/.test(size)||!stream)return json({error:'Content-Length must be the positive file size'},411);
 const length=Number(size);
 if(length>maxBytes)return json({error:`File exceeds ${maxBytes} bytes`},413);
 const metadata=req.headers.get('x-appfolio-upload')??'';
 if(!/^[A-Za-z0-9_-]{1,8192}$/.test(metadata))return json({error:'Expected base64url JSON in X-AppFolio-Upload'},400);
 let args;
 try{args=JSON.parse(Buffer.from(metadata,'base64url').toString('utf8'));}
 catch{return json({error:'Invalid upload metadata'},400);}
 if(uploading)return json({error:'Another binary upload is running'},429);
 uploading=true;
 let submitted=false;
 try{
  const result=await execute('call_endpoint',args,env,(...params)=>{
   submitted=true;
   return fetcher(...params);
  },{stream,length,signal:req.signal});
  return json(result,201);
 }catch(e){
  if(/^AppFolio upstream status [45]\d\d$/.test(e.message)){
   return json({error:e.message},Number(e.message.slice(-3)));
  }
  if(submitted)return json({error:'Upload outcome unknown. Check the record before retrying.'},502);
  if(e.message===WRITE_APPROVAL_ERROR)return json({error:e.message},403);
  if(e.message==='Account credentials unavailable')return json({error:e.message},503);
  return json({error:'Invalid upload metadata or operation'},400);
 }finally{uploading=false;}
}

export async function handleRequest(req,env,fetcher=fetch,options={}){
 const supplied=Buffer.from(req.headers.get('authorization')||''),expected=Buffer.from(`Bearer ${env.MCP_SERVICE_TOKEN||''}`);
 if(!env.MCP_SERVICE_TOKEN||supplied.length!==expected.length||!timingSafeEqual(supplied,expected))return json({error:'Unauthorized'},401);
 if(req.headers.has('origin'))return json({error:'Origin refused'},403);
 const pathname=new URL(req.url).pathname;
 if(pathname!=='/mcp'&&!(options.binaryUploads&&pathname==='/attachment-upload'))return json({error:'Not found'},404);
 if(req.method!=='POST')return json({error:'Method refused'},405);
 if(pathname==='/attachment-upload')return binaryUpload(req,env,options.binaryFetcher??fetcher,options.binaryBody??req.body,options.maxBinaryUploadBytes??DEFAULT_BINARY_UPLOAD_BYTES);
 let m;try{m=JSON.parse(await limitedText(req.body,MAX_INPUT+(writesEnabled(env)?MAX_BASE64:0)));}catch{return json({error:'Invalid or oversized request'},400);}
 if(!object(m)||m.jsonrpc!=='2.0'||typeof m.method!=='string'||Array.isArray(m.id)||object(m.id))return json({error:'Invalid JSON-RPC'},400);
 if(m.method==='notifications/initialized')return new Response(null,{status:202});
 const reply=result=>json({jsonrpc:'2.0',id:m.id??null,result});
 if(m.method==='initialize')return reply({protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:writesEnabled(env)?`AppFolio MCP Server (hosted ${account(env)})`:'AppFolio MCP Server (hosted read-only)',version:'0.1.0-hosted.3'}});
 if(m.method==='ping')return reply({});if(m.method==='tools/list')return reply({tools:advertisedTools(env)});
 if(m.method!=='tools/call')return json({jsonrpc:'2.0',id:m.id??null,error:{code:-32601,message:'Method unavailable'} });
 try{return reply({content:[{type:'text',text:JSON.stringify(await execute(m.params?.name,m.params?.arguments??{},env,fetcher))}]});}
 catch(e){const message=['Account credentials unavailable','Upstream response exceeded hosted row limit',WRITE_APPROVAL_ERROR].includes(e.message)||/^AppFolio upstream status \d{3}$/.test(e.message)?e.message:writesEnabled(env)?'Request refused by hosted policy':'Request refused by hosted read-only policy';return reply({isError:true,content:[{type:'text',text:message}]});}
}
export default {fetch(req,env){return handleRequest(req,env);}};
