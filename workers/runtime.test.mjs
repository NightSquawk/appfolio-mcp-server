import test from 'node:test';
import assert from 'node:assert/strict';
import worker,{tools,execute,checkUpstream,upstream,handleRequest,binaryUploadLimit,DEFAULT_BINARY_UPLOAD_BYTES} from './index.mjs';
import c from './catalog.json' with {type:'json'};
const env={MCP_SERVICE_TOKEN:'fixture-service',APPFOLIO_VHOST:'fixture',APPFOLIO_DB_CLIENT_ID:'fixture-id',APPFOLIO_DB_CLIENT_SECRET:'fixture-secret',APPFOLIO_DB_DEVELOPER_ID:'fixture-developer',APPFOLIO_CLIENT_ID:'fixture-report-id',APPFOLIO_CLIENT_SECRET:'fixture-report-secret'};
let calls=[];const fixture=async(url,init)=>{calls.push({url,init});return Response.json({data:[{fixture:true}],next_page_path:'/api/v0/properties?page[number]=2'});};
const req=(method,params,token='fixture-service')=>new Request('https://fixture.invalid/mcp',{method:'POST',headers:token?{Authorization:`Bearer ${token}`}:{},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
test('six stable tool names; complete 137 report and 156 endpoint catalog',async()=>{assert.equal(tools.length,6);assert.equal(c.reports.reports.length,137);assert.equal(c.database.endpoints.length,156);const r=await worker.fetch(req('tools/list'),env);assert.equal((await r.json()).result.tools.length,6);});
test('missing/wrong bearer and missing configured bearer fail closed',async()=>{for(const token of ['', 'wrong'])assert.equal((await worker.fetch(req('tools/list',{},token),env)).status,401);assert.equal((await worker.fetch(req('tools/list'),{})).status,401);});
test('Origin, paths, methods, batch and oversized input rejected',async()=>{let r=req('tools/list');r.headers.set('origin','https://fixture.invalid');assert.equal((await worker.fetch(r,env)).status,403);assert.equal((await worker.fetch(new Request('https://fixture.invalid/other',{headers:{Authorization:'Bearer fixture-service'}}),env)).status,404);assert.equal((await worker.fetch(new Request('https://fixture.invalid/mcp',{headers:{Authorization:'Bearer fixture-service'}}),env)).status,405);for(const body of ['[]','x'.repeat(32769)])assert.equal((await worker.fetch(new Request('https://fixture.invalid/mcp',{method:'POST',headers:{Authorization:'Bearer fixture-service'},body}),env)).status,400);});
test('all 98 mutation operations refuse before any upstream',async()=>{calls=[];for(const e of c.database.endpoints.filter(e=>e.method!=='GET'||e.writeOperation))await assert.rejects(execute('call_endpoint',{operation_id:e.operationId},env,fixture));assert.equal(calls.length,0);});
test('all 58 GET routes admitted only as their fixed GET route',()=>{let n=0;for(const e of c.database.endpoints.filter(e=>e.method==='GET'&&!e.writeOperation)){const path=e.path.replace(/\{[^}]+\}/g,'fixture-id');checkUpstream('https://api.appfolio.com/api/v0'+path,'GET',env);for(const method of ['POST','PUT','PATCH','DELETE'])assert.throws(()=>checkUpstream('https://api.appfolio.com/api/v0'+path,method,env));n++;}assert.equal(n,58);});
test('report POST gate admits only 137 named read reports',()=>{for(const r of c.reports.reports)checkUpstream(`https://fixture.appfolio.com/api/v2/reports/${r.slug}.json`,'POST',env);for(const url of ['https://fixture.appfolio.com/api/v2/reports/not_a_report.json','https://other.appfolio.com/api/v2/reports/rent_roll.json','https://api.appfolio.com/api/v0/../properties','https://evil.invalid/api/v0/properties','http://api.appfolio.com/api/v0/properties'])assert.throws(()=>checkUpstream(url,'POST',env));});
test('DB read sends fixed host, GET, auth, bounded page; never follows next-page URL',async()=>{calls=[];const d=await execute('call_endpoint',{operation_id:'get_properties',page:{size:1},paginate_results:false},env,fixture);assert.equal(calls.length,1);assert.equal(calls[0].init.method,'GET');assert.equal(calls[0].init.redirect,'manual');assert.equal(new URL(calls[0].url).searchParams.get('page[size]'),'1');assert.equal(d.result.data.length,1);});
test('invalid inputs, pagination overrides, writes, traversal, uploads and unknown tools have no upstream',async()=>{calls=[];for(const a of [{operation_id:'get_properties',page:{size:101}},{operation_id:'get_properties',page:{number:0}},{operation_id:'get_properties',query:{'_method':'POST'}},{operation_id:'get_properties',body:{}},{operation_id:'get_properties',file:{path:'/etc/passwd'}},{operation_id:'get_properties',paginate_results:true},{operation_id:'../properties'},{operation_id:'get_properties',filters:{'Id]':'x'}},{operation_id:'get_properties',path_params:{unknown:'x'}}])await assert.rejects(execute('call_endpoint',a,env,fixture));await assert.rejects(execute('unknown',{},env,fixture));assert.equal(calls.length,0);});
test('reports enforce required filters, filter names, bounded rows and single-page behavior',async()=>{calls=[];const report=Object.values(c.reportSpecs).find(s=>s.requiredFilters.length===0);assert.ok(report);await execute('run_report',{report_name:report.slug,limit:1},env,async(url,init)=>{calls.push({url,init});const body=JSON.parse(init.body);assert.equal(body.limit,1);assert.equal(body.paginate_results,true);return Response.json({results:[{fixture:true}],next_page_url:'https://evil.invalid'});});assert.equal(calls.length,1);for(const a of [{report_name:report.slug,limit:101},{report_name:report.slug,paginate_results:false},{report_name:report.slug,filters:{limit:100000}},{report_name:report.slug,filters:{unknown:true}}])await assert.rejects(execute('run_report',a,env,fixture));});
test('upstream byte and row limits; no redirect following or error-body disclosure',async()=>{const url='https://api.appfolio.com/api/v0/properties';for(const response of [new Response('x'.repeat(1048577)),Response.json({data:Array(101).fill({fixture:true})})])await assert.rejects(upstream(url,'GET',{},undefined,env,async()=>response));for(const status of [302,401,500])await assert.rejects(upstream(url,'GET',{},undefined,env,async()=>new Response('private fixture must not appear',{status})),new RegExp(`^Error: AppFolio upstream status ${status}$`));});

const production = {...env, APPFOLIO_ACCOUNT_MODE:'production', APPFOLIO_VHOST:'production-fixture', APPFOLIO_ENABLE_WRITES:true};
const practice = {...production, APPFOLIO_ACCOUNT_MODE:'practice', APPFOLIO_VHOST:'practice-fixture'};

test('only explicitly enabled account modes advertise approval and multipart inputs', async () => {
  for (const [settings, enabled] of [[production, true], [practice, true], [{...practice, APPFOLIO_ENABLE_WRITES:false}, false], [{...practice, APPFOLIO_ACCOUNT_MODE:'other'}, false], [{...production, APPFOLIO_ENABLE_WRITES:'true'}, false]]) {
    const response = await worker.fetch(req('tools/list'), settings);
    const tool = (await response.json()).result.tools.find(tool => tool.name === 'call_endpoint');
    assert.equal(tool.annotations.readOnlyHint, !enabled);
    assert.equal('authorization_confirmed' in tool.inputSchema.properties, enabled);
  }
});

test('unapproved writes, disabled Practice writes, caller-supplied methods and paths never reach upstream', async () => {
  calls = [];
  const write = {operation_id:'post_charges', body:{Amount:10}};
  for (const [args, settings] of [
    [write, production], [{...write, authorization_confirmed:false}, production],
    [write, practice], [{...write, authorization_confirmed:true}, {...practice, APPFOLIO_ENABLE_WRITES:false}],
    [{...write, authorization_confirmed:true, query:{_method:'GET'}}, production],
    [{...write, authorization_confirmed:true, method:'DELETE'}, production],
    [{operation_id:'post_work_orders_workorderid_notes', authorization_confirmed:true, path_params:{WorkOrderId:'../'}, body:{}}, production],
  ]) await assert.rejects(execute('call_endpoint', args, settings, fixture));
  assert.equal(calls.length, 0);
});

test('approved cataloged JSON mutations use only the fixed API method and path', async () => {
  calls = [];
  const mutations = Object.values(c.endpointSpecs).filter(spec => spec.writeOperation && spec.requestBody?.contentType !== 'multipart/form-data');
  for (const spec of mutations) {
    const path_params = Object.fromEntries((spec.pathParams ?? []).map(param => [param.name, 'fixture-id']));
    const result = await execute('call_endpoint', {
      operation_id:spec.operationId, authorization_confirmed:true, path_params,
      ...(spec.method !== 'DELETE' ? {body:{fixture:true}} : {}),
    }, production, fixture);
    const call = calls.at(-1);
    assert.equal(call.url, 'https://api.appfolio.com/api/v0' + spec.path.replace(/\{[^}]+\}/g, 'fixture-id'));
    assert.equal(call.init.method, spec.method);
    assert.equal(call.init.redirect, 'manual');
    assert.equal(result.method, spec.method);
  }
  assert.equal(calls.length, 84);
  assert.throws(() => checkUpstream('https://api.appfolio.com/api/v0/charges?unexpected=true', 'POST', production));
});

test('approved attachment sends bounded bytes and rejects local paths and invalid content', async () => {
  calls = [];
  const args = {operation_id:'post_bills_billid_attachments', authorization_confirmed:true, path_params:{BillId:'fixture-id'}};
  await assert.rejects(execute('call_endpoint', {...args, file:{path:'/local/fixture.pdf'}}, production, fixture));
  await assert.rejects(execute('call_endpoint', {...args, file:{filename:'fixture.pdf', base64:'invalid!'}}, production, fixture));
  assert.equal(calls.length, 0);
  const bytes = Buffer.alloc(3000, 65);
  await execute('call_endpoint', {...args, file:{filename:'fixture.pdf', base64:bytes.toString('base64'), content_type:'application/pdf'}}, production, fixture);
  const file = calls[0].init.body.get('File');
  assert.equal(file.name, 'fixture.pdf');
  assert.equal(file.type, 'application/pdf');
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes);
});


test('approved Practice write uses its own database credentials and catalog route', async () => {
  calls = [];
  const sandbox = {...practice, APPFOLIO_DB_CLIENT_ID:'practice-id', APPFOLIO_DB_CLIENT_SECRET:'practice-secret', APPFOLIO_DB_DEVELOPER_ID:'practice-developer'};
  await execute('call_endpoint', {operation_id:'post_charges', authorization_confirmed:true, body:{fixture:true}}, sandbox, fixture);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.appfolio.com/api/v0/charges');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, 'Basic ' + btoa('practice-id:practice-secret'));
  assert.equal(calls[0].init.headers['X-AppFolio-Developer-ID'], 'practice-developer');
});

const attachment = {
  operation_id: 'post_work_orders_workorderid_attachments',
  path_params: {WorkOrderId:'fixture-id'},
  file: {filename:'fixture.pdf', content_type:'application/pdf'},
  authorization_confirmed: true,
};

function binaryRequest(size, body, args=attachment, headers={}) {
  return new Request('http://localhost/attachment-upload', {
    method:'POST', body, duplex:'half',
    headers:{
      Authorization:'Bearer fixture-service',
      'Content-Type':'application/octet-stream',
      'Content-Length':String(size),
      'X-AppFolio-Upload':Buffer.from(JSON.stringify(args)).toString('base64url'),
      ...headers,
    },
  });
}

test('binary route validates authentication, account, operation, approval and size before calling AppFolio', async () => {
  const file = Buffer.from('fixture');
  const forbidden = () => assert.fail('Request reached upstream');
  const cases = [
    [binaryRequest(file.length,file), practice, false, 404],
    [binaryRequest(file.length,file), {...practice, APPFOLIO_ENABLE_WRITES:false}, true, 404],
    [binaryRequest(file.length,file,attachment,{Authorization:'Bearer wrong'}), practice, true, 401],
    [binaryRequest(file.length,file,attachment,{Origin:'https://fixture.invalid'}), practice, true, 403],
    [binaryRequest(DEFAULT_BINARY_UPLOAD_BYTES+1,file), practice, true, 413],
    [binaryRequest(0,file), practice, true, 411],
    [binaryRequest(file.length,file,{...attachment, authorization_confirmed:false}), practice, true, 403],
    [binaryRequest(file.length,file,{operation_id:'get_properties'}), practice, true, 400],
    [binaryRequest(file.length,file,{...attachment, operation_id:'post_charges'}), practice, true, 400],
    [binaryRequest(file.length,file,{...attachment,file:{...attachment.file,path:'/local.pdf'}}), practice, true, 400],
  ];
  for(const [request,settings,binaryUploads,status] of cases){
    const response=await handleRequest(request,settings,forbidden,{binaryUploads});
    assert.equal(response.status,status,await response.text());
  }
});

test('the host can raise or lower the binary cap and invalid overrides fail', async () => {
  assert.equal(binaryUploadLimit(),1_000_000_000);
  assert.equal(binaryUploadLimit('2000000000'),2_000_000_000);
  for(const invalid of ['', '0', '-1', '1.5', '1e9', '9007199254740992']){
    assert.throws(()=>binaryUploadLimit(invalid),/APPFOLIO_MAX_BINARY_UPLOAD_BYTES/);
  }
  const file=Buffer.from('abc');
  const maxBinaryUploadBytes=binaryUploadLimit('3');
  const options={binaryUploads:true,maxBinaryUploadBytes};
  const oversized=await handleRequest(binaryRequest(4,file),practice,
    ()=>assert.fail('Request reached upstream'),options);
  assert.equal(oversized.status,413);
  assert.equal((await oversized.json()).error,'File exceeds 3 bytes');
  const accepted=await handleRequest(binaryRequest(3,file),practice,async(_url,init)=>{
    for await(const _chunk of init.body) { /* Drain the simulated request. */ }
    return Response.json({Id:'fixture-attachment'},{status:201});
  },options);
  assert.equal(accepted.status,201);
});

test('binary uploads preserve the file and form fields in the upstream multipart request', async () => {
  const file = Buffer.from([0xff, 0, 0x0d, 0x0a, 0x42]);
  const args = {
    ...attachment, operation_id:'post_properties_propertyid_marketing_photos',
    path_params:{PropertyId:'fixture-id'}, body:{Position:1},
    file:{filename:'fixture.jpg',content_type:'image/jpeg'},
  };
  const response=await handleRequest(binaryRequest(file.length,file,args),practice,async(url,init)=>{
    assert.equal(url,'https://api.appfolio.com/api/v0/properties/fixture-id/marketing_photos');
    const wire=new Request(url,init);
    const bytes=await wire.arrayBuffer();
    assert.equal(bytes.byteLength,Number(init.headers['Content-Length']));
    const form=await new Response(bytes,{headers:wire.headers}).formData();
    assert.equal(form.get('Position'),'1');
    assert.equal(form.get('File').name,'fixture.jpg');
    assert.equal(form.get('File').type,'image/jpeg');
    assert.deepEqual(Buffer.from(await form.get('File').arrayBuffer()),file);
    return Response.json({Id:'fixture-attachment'},{status:201});
  },{binaryUploads:true});
  assert.equal(response.status,201);
  assert.equal((await response.json()).result.Id,'fixture-attachment');
});

test('binary upload streams exactly 1 GB and rejects a truncated body with an unknown outcome', async () => {
  const block=Buffer.alloc(1_000_000,0x61);
  async function* file(){
    for(let offset=0;offset<DEFAULT_BINARY_UPLOAD_BYTES;offset+=block.length)yield block;
  }
  const response=await handleRequest(binaryRequest(DEFAULT_BINARY_UPLOAD_BYTES,ReadableStream.from(file())),practice,async(_url,init)=>{
    let fileBytes=0;
    let multipartBytes=0;
    for await(const chunk of init.body){
      if(chunk===block)fileBytes+=chunk.length;
      multipartBytes+=chunk.length;
    }
    assert.equal(fileBytes,DEFAULT_BINARY_UPLOAD_BYTES);
    assert.equal(multipartBytes,Number(init.headers['Content-Length']));
    return Response.json({Id:'fixture-attachment'},{status:201});
  },{binaryUploads:true});
  assert.equal(response.status,201);

  const truncated=await handleRequest(binaryRequest(block.length+1,block),practice,async(_url,init)=>{
    for await(const _chunk of init.body) { /* Drain the simulated request. */ }
    assert.fail('A truncated stream completed');
  },{binaryUploads:true});
  assert.equal(truncated.status,502);
  assert.match((await truncated.json()).error,/outcome unknown/);
});
