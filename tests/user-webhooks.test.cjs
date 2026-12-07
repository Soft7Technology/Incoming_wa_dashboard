const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { loadSource } = require('./helpers/background-database.cjs');
const target = loadSource('src/app/utils/webhookTarget.ts');
class HttpError extends Error { constructor({message}) { super(message); } }
const deps = { '../utils/webhookTarget': target, '@surefy/exceptions/HTTP400Error': HttpError, '@surefy/exceptions/HTTP404Error': HttpError };
const { UserWebhookService } = loadSource('src/app/services/userWebhook.service.ts', deps);
test('registration rejects identity injection, private URLs and unbounded delivery settings', () => {
  const service = new UserWebhookService();
  const body = { url: 'https://hooks.example.com/wa', events: ['message.received'] };
  assert.equal(service.validate(body).events, '["message.received"]');
  for (const extra of [{user_id:'other'}, {company_id:'other'}, {events:['anything']}, {max_retries:99}, {timeout_ms:0}, {headers:{Authorization:'x'}}])
    assert.throws(() => service.validate({...body,...extra}));
  for (const url of ['http://example.com', 'https://127.0.0.1', 'https://[::1]', 'https://localhost', 'https://a:b@example.com', 'https://example.com:8443'])
    assert.throws(() => service.validate({...body,url}));
});
test('list and ownership queries constrain company and user and omit secrets', () => {
  const db = require('knex')({client:'pg'});
  const service = new UserWebhookService(db);
  const q = service.list({companyId:'company-a',userId:'user-a'}).toSQL();
  assert.ok(q.bindings.includes('company-a')); assert.ok(q.bindings.includes('user-a'));
  assert.match(q.sql,/deleted_at/); assert.doesNotMatch(q.sql,/secret/);
});
test('other user webhook IDs cannot be updated, deleted, logged or retried', async () => {
  const q = {where(){return this},whereNull(){return this},first:async()=>undefined};
  const service = new UserWebhookService(()=>q); const scope={companyId:'company',userId:'user'};
  const id='12345678-1234-1234-1234-123456789012';
  await assert.rejects(service.update(scope,id,{status:'inactive'}),/not found/);
  await assert.rejects(service.remove(scope,id),/not found/);
  await assert.rejects(service.logs(scope,id),/not found/);
  await assert.rejects(service.retry(scope,id),/not found/);
});
test('delivery filters by owner and signs the exact user event envelope', async () => {
  let scope, saved, sent;
  const hook={id:'hook',user_id:'owner',secret:'test-secret',url:'https://hooks.example.com',max_retries:0,timeout_ms:1000};
  const service = loadSource('src/app/services/webhook.service.ts', {
    '../utils/webhookTarget': target,
    './webhookAttempt.service': {start:async()=> 'attempt', finish:async()=>{}},
    '@surefy/console/models/webhook.model': {findActiveWebhooks:async(...args)=>{scope=args;return [hook]},updateLastTriggered:async()=>{}},
    '@surefy/console/models/webhookLog.model': {create:async data=>{saved=data;return {id:'delivery'}},updateAttempt:async()=>{}},
    axios:{post:async(url,payload,options)=>{sent={url,payload,options};return {status:200,data:{}}}},
  }).default;
  await service.triggerWebhook('company','message.received',{content:{text:'Hello'}},'owner');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(scope[2],'owner'); assert.equal(saved.payload.user_id,'owner');
  assert.equal(sent.payload.id,saved.payload.id);
  assert.equal(sent.options.headers['X-Webhook-Signature'],crypto.createHmac('sha256','test-secret').update(JSON.stringify(sent.payload)).digest('hex'));
  assert.equal(sent.options.maxRedirects,0); assert.equal(sent.options.proxy,false);
});

test('every HTTP retry has its own record and retains the same JSON event', async () => {
  const records=[], completed=[]; let calls=0;
  const service=loadSource('src/app/services/webhook.service.ts', {
    '../utils/webhookTarget':target,
    './webhookAttempt.service':{start:async(h,l,e,p)=>{records.push(p);return String(records.length)},finish:async(id,time,response)=>completed.push([id,response.status])},
    '@surefy/console/models/webhook.model':{updateLastTriggered:async()=>{}},
    '@surefy/console/models/webhookLog.model':{updateAttempt:async()=>{}},
    axios:{post:async()=>({status:++calls===1?503:200,data:{ok:true}})},
  },{setTimeout:fn=>{fn();return 0}}).default;
  await service.sendWebhook({id:'hook',company_id:'company',user_id:'user',url:'https://hooks.example.com',max_retries:1,timeout_ms:1000},'log','message.delivered',{id:'event',test:true});
  assert.equal(calls,2);assert.equal(records.length,2);assert.deepEqual(records[0],records[1]);
  assert.deepEqual(completed,[['1',503],['2',200]]);
});

test('completion logging failure does not resend a successful HTTP request', async()=>{
  let calls=0;
  const service=loadSource('src/app/services/webhook.service.ts',{
    '../utils/webhookTarget':target,
    './webhookAttempt.service':{start:async()=> 'attempt',finish:async()=>{throw new Error('database unavailable')}},
    axios:{post:async()=>{calls++;return {status:200,data:{}}}},
  }).default;
  await assert.rejects(service.sendWebhook({url:'https://hooks.example.com',max_retries:3},'log','message.read',{}),/database unavailable/);
  assert.equal(calls,1);
});

test('attempt filters preserve tenant scope and validate pagination/date/event filters',async()=>{
  const db=require('knex')({client:'pg'}), service=new UserWebhookService(db);
  service.owned=async()=>({id:'hook'});
  const scope={companyId:'company',userId:'user'};
  const sql=service.attemptQuery(scope,'hook',{event:'message.delivered',from:'2026-12-01',to:'2027-01-01'}).toSQL();
  for(const value of ['company','user','hook','message.delivered'])assert.ok(sql.bindings.includes(value));
  assert.throws(()=>service.attemptQuery(scope,'hook',{event:'invalid'}));
  assert.throws(()=>service.attemptQuery(scope,'hook',{from:'bad'}));
  await assert.rejects(service.attempts(scope,'hook',{limit:101}),/Invalid/);
});

test('receiver verifies raw-body signature, owner and delivery before storing an acknowledgment',async()=>{
  const hook={id:'12345678-1234-1234-1234-123456789012',user_id:'user',company_id:'company',secret:'test-secret'};
  const payload={id:'event',user_id:'user',company_id:'company',event:'message.delivered',test:true};
  let saved;
  const db=table=>({where(){return this},whereNull(){return this},first:async()=>table==='webhooks'?hook:{payload,event_type:payload.event},insert:async data=>{saved=data}});
  const receive=loadSource('src/app/http/controllers/webhookReceiver.controller.ts',{'@surefy/database':db,'@surefy/utils/Controller':{tryCatchAsync:fn=>fn}}).receiveWebhookTest;
  const raw=Buffer.from(JSON.stringify(payload)), signature=crypto.createHmac('sha256',hook.secret).update(raw).digest('hex');
  const res={code:200,status(c){this.code=c;return this},json(body){this.body=body;return this}};
  const req={params:{id:hook.id},body:payload,rawBody:raw,get:key=>key==='X-Webhook-Signature'?signature:hook.id};
  await receive(req,res);assert.equal(res.code,200);assert.deepEqual(JSON.parse(saved.response_body),JSON.parse(JSON.stringify(res.body)));
  saved=undefined;await receive({...req,rawBody:Buffer.from('{}')},res);assert.equal(res.code,401);assert.equal(saved,undefined);
  const other={...payload,user_id:'other'}, otherRaw=Buffer.from(JSON.stringify(other));
  await receive({...req,body:other,rawBody:otherRaw,get:key=>key==='X-Webhook-Signature'?crypto.createHmac('sha256',hook.secret).update(otherRaw).digest('hex'):hook.id},res);
  assert.equal(res.code,400);assert.equal(saved,undefined);
});
