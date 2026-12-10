const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const knex = require('knex');
const express = require('express');
const { DatabaseSync } = require('node:sqlite');
const { loadSource } = require('./helpers/background-database.cjs');
class CustomError extends Error {constructor(message,statusCode,_operational,details){super(message);Object.assign(this,{statusCode,details});}}
const errors=Object.fromEntries([400,403,404].map(code=>[`@surefy/exceptions/HTTP${code}Error`,class extends CustomError {constructor({message}){super(message,code);}}]));
const owner={userId:randomUUID(),ownerId:null,companyId:randomUUID()};owner.ownerId=owner.userId;
const member={userId:randomUUID(),ownerId:owner.userId,companyId:owner.companyId,email:'member@example.test'};
const input={title:'Welcome',shortcut:'/Welcome',message:'Hello!\nHow can we help you?'};
const plain=value=>JSON.parse(JSON.stringify(value));
function fixture(){
  const db=knex({client:'pg'}),memory=new DatabaseSync(':memory:'),queries=[];
  memory.function('gen_random_uuid',()=>randomUUID());
  memory.exec(`CREATE TABLE inbox_quick_replies (id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()),user_id TEXT NOT NULL, company_id TEXT NOT NULL,
    title TEXT NOT NULL,shortcut TEXT NOT NULL,message TEXT NOT NULL,created_at TEXT DEFAULT CURRENT_TIMESTAMP,updated_at TEXT DEFAULT CURRENT_TIMESTAMP,deleted_at TEXT);
    CREATE UNIQUE INDEX inbox_quick_replies_active_shortcut_unique ON inbox_quick_replies(company_id,user_id,shortcut) WHERE deleted_at IS NULL;
    CREATE TABLE user_team(id TEXT,company_id TEXT,invite_sent_by TEXT,invite_status TEXT,user_id TEXT,email TEXT);`);
  memory.prepare('INSERT INTO user_team VALUES(?,?,?,?,?,?)').run(randomUUID(),owner.companyId,owner.userId,'accepted',member.userId,member.email);
  db.client.runner=builder=>({run:async()=>{
    const q=builder.toSQL();queries.push(q);
    // Execute the production PostgreSQL query with SQLite's equivalent LIKE syntax.
    const sql=q.sql.replace(/("[^"]+") ilike \?/g,"$1 like ? escape '\\'");
    try {const rows=memory.prepare(sql).all(...q.bindings);return q.method==='first'?rows[0]:rows;}
    catch(error){if(/UNIQUE constraint failed/.test(error.message)){error.code='23505';error.constraint='inbox_quick_replies_active_shortcut_unique';}throw error;}
  }});
  const module=loadSource('src/app/services/quickReply.service.ts',{'@surefy/database':db,...errors,'@surefy/exceptions/CustomError':{CustomError}});
  return {db,memory,queries,module,service:new module.QuickReplyService(db),close:async()=>{memory.close();await db.destroy();}};
}

test('quick replies validate content, shortcut and query boundaries without accepting tenant fields',async()=>{
 const f=fixture();try{
  assert.deepEqual(plain(f.module.quickReplyInput(input)),{...input,shortcut:'welcome'});
  for(const data of [null,[],{}, {...input,user_id:owner.userId},{...input,message:'  '},{...input,message:'x'.repeat(4097)},
    {...input,title:'x'.repeat(101)},{...input,shortcut:'/bad space'},{...input,shortcut:'//bad'},{...input,message:'a\0b'}]) assert.throws(()=>f.module.quickReplyInput(data),e=>e.statusCode===400);
  assert.deepEqual(plain(f.module.quickReplyInput({message:'  text\n'},true)),{message:'  text\n'});
  for(const query of [{page:'0'},{limit:'101'},{page:['1']},{limit:'1.5'},{search:{}},{search:'a'.repeat(101)}])assert.throws(()=>f.module.quickReplyListInput(query),e=>e.statusCode===400);
 }finally{await f.close();}
});

test('owner CRUD persists replies, reports duplicate shortcuts, and lets deleted shortcuts be reused',async()=>{
 const f=fixture();try{
  const reply=await f.service.create(owner,input);assert.equal(reply.shortcut,'welcome');assert.equal(reply.message,input.message);
  await assert.rejects(f.service.create(owner,{...input,shortcut:'WELCOME'}),e=>e.statusCode===409&&e.details.code==='QUICK_REPLY_SHORTCUT_EXISTS');
  const second=await f.service.create(owner,{...input,shortcut:'hours'});
  await assert.rejects(f.service.update(owner,second.id,{shortcut:'/Welcome'}),e=>e.statusCode===409);
  const changed=await f.service.update(owner,reply.id,{message:'New text'});assert.equal(changed.title,'Welcome');assert.equal(changed.message,'New text');
  assert.equal((await f.service.get(owner,reply.id)).message,'New text');
  assert.deepEqual(plain(await f.service.remove(owner,reply.id)),{id:reply.id,deleted:true});
  await assert.rejects(f.service.get(owner,reply.id),e=>e.statusCode===404);
  await assert.rejects(f.service.update(owner,reply.id,{title:'old'}),e=>e.statusCode===404);
  await assert.rejects(f.service.remove(owner,reply.id),e=>e.statusCode===404);
  assert.equal((await f.service.create(owner,input)).shortcut,'welcome');
 }finally{await f.close();}
});

test('another account in the same company and another company cannot read or change replies',async()=>{
 const f=fixture();try{
  const reply=await f.service.create(owner,input);
  const otherUser=randomUUID();
  for(const context of [{userId:otherUser,ownerId:otherUser,companyId:owner.companyId},{...owner,companyId:randomUUID()}]){
   assert.equal((await f.service.list(context,{})).pagination.total,0);
   await assert.rejects(f.service.get(context,reply.id),e=>e.statusCode===404);
   await assert.rejects(f.service.update(context,reply.id,{message:'foreign'}),e=>e.statusCode===404);
   await assert.rejects(f.service.remove(context,reply.id),e=>e.statusCode===404);
   assert.equal((await f.service.create(context,input)).shortcut,'welcome');
  }
  assert.equal((await f.service.get(owner,reply.id)).message,input.message);
 }finally{await f.close();}
});

test('accepted members share owner replies but cannot mutate them; revoked membership removes access',async()=>{
 const f=fixture();try{
  const reply=await f.service.create(owner,input);
  assert.equal((await f.service.list(member,{})).can_manage,false);
  assert.equal((await f.service.get(member,reply.id)).id,reply.id);
  for(const action of [()=>f.service.create(member,input),()=>f.service.update(member,reply.id,{message:'x'}),()=>f.service.remove(member,reply.id)])await assert.rejects(action,e=>e.statusCode===403);
  f.memory.exec('DELETE FROM user_team');
  await assert.rejects(f.service.list(member,{}),e=>e.statusCode===403);
  await assert.rejects(f.service.get(member,reply.id),e=>e.statusCode===403);
  await assert.rejects(f.service.list({...member,companyId:randomUUID()},{}),e=>e.statusCode===403);
 }finally{await f.close();}
});

test('search composes with account scope before pagination and treats wildcard characters literally',async()=>{
 const f=fixture();try{
  for(let i=0;i<6;i++)await f.service.create(owner,{title:'Business hours',shortcut:`hours_${i}`,message:i===3?'Discount: 50% off':'Open daily'});
  await f.service.create(owner,input);
  const page=await f.service.list(owner,{search:'hours',page:'2',limit:'2'});
  assert.deepEqual(plain(page.pagination),{page:2,limit:2,total:6,total_pages:3});
  assert.deepEqual(page.quick_replies.map(r=>r.shortcut),['hours_2','hours_3']);
  assert.equal((await f.service.list(owner,{search:'%'})).pagination.total,1);
  assert.equal((await f.service.list(owner,{search:'hours_'})).pagination.total,6);
  assert.equal((await f.service.list(owner,{search:'hours_',page:'10'})).quick_replies.length,0);
  assert.equal((await f.service.list(owner,{search:'missing'})).pagination.total_pages,0);
 }finally{await f.close();}
});

test('HTTP quick-reply API wraps results, preserves text, rejects spoofed ownership and returns proper errors',async()=>{
 const f=fixture();
 const controller=loadSource('src/app/http/controllers/quickReply.controller.ts',{
  '../../services/quickReply.service':f.service,
  '@surefy/utils/Controller':{tryCatchAsync:fn=>(req,res,next)=>Promise.resolve(fn(req,res)).catch(next),
   successResponse:(_req,res,message,data,status=200)=>res.status(status).json({success:true,message,data})},
 }).default;
 const route=loadSource('src/routes/quickReply.route.ts',{express,'../app/http/controllers/quickReply.controller':controller}).default;
 const app=express();app.use(express.json());app.use((req,res,next)=>{
  if(!req.headers.authorization)return res.sendStatus(401);
  Object.assign(req,req.headers.authorization==='member'?member:owner);next();
 });app.use('/quick-replies',route);app.use((e,_req,res,_next)=>res.status(e.statusCode||500).json({message:e.message,error:e.details}));
 const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
 const call=(path='',method='GET',body,actor='owner')=>fetch(`http://127.0.0.1:${server.address().port}/quick-replies${path}`,{method,headers:{Authorization:actor,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
 try{
  assert.equal((await call('','GET',undefined,'')).status,401);
  const created=await call('','POST',input);assert.equal(created.status,201);const reply=(await created.json()).data;
  assert.equal((await (await call('','GET',undefined,'member')).json()).data.quick_replies[0].id,reply.id);
  assert.equal((await call('/'+reply.id,'PATCH',{message:'Edited'})).status,200);
  assert.equal((await call('','POST',{...input,company_id:randomUUID()})).status,400);
  assert.equal((await call('','POST',input)).status,409);
  assert.equal((await call('/'+reply.id,'DELETE',undefined,'member')).status,403);
  assert.equal((await call('/'+reply.id,'DELETE')).status,200);
  assert.equal((await call('/'+reply.id)).status,404);
  assert.equal((await call('/invalid')).status,400);
 }finally{await new Promise(resolve=>server.close(resolve));await f.close();}
});

test('migration creates owner/company foreign keys and scoped uniqueness for active shortcuts',async()=>{
 const db=knex({client:'pg'}),sql=[];
 db.client.runner=builder=>({run:async()=>{const queries=builder.toSQL();for(const q of Array.isArray(queries)?queries:[queries])sql.push(q.sql);}});
 try{
  const migration=loadSource('src/database/migrations/20261209000001_inbox_quick_replies.ts');
  await migration.up(db);
  const ddl=sql.join('\n');
  assert.match(ddl,/create table "inbox_quick_replies"/);
  assert.match(ddl,/foreign key \("user_id"\) references "users"/);
  assert.match(ddl,/foreign key \("company_id"\) references "companies"/);
  assert.match(ddl,/CREATE UNIQUE INDEX inbox_quick_replies_active_shortcut_unique/);
  assert.match(ddl,/\(company_id, user_id, shortcut\) WHERE deleted_at IS NULL/);
 }finally{await db.destroy();}
});
