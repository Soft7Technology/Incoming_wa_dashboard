const { test } = require('node:test');
const assert = require('node:assert/strict');
const knex = require('knex');
const express = require('express');
const { loadSource } = require('./helpers/background-database.cjs');
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const owner=id(1), company=id(2), member=id(3), other=id(4), contactId=id(5), sender=id(6);
class HttpError extends Error { constructor({message}, statusCode=400) { super(message); this.statusCode=statusCode; } }
const errors = Object.fromEntries([400,403,404].map(code=>[`@surefy/exceptions/HTTP${code}Error`,class extends HttpError {constructor(data){super(data,code)}}]));
function fixture() {
  const db=knex({client:'pg'}), queries=[];
  const contact={id:contactId,user_id:owner,company_id:company,phone_number_id:sender,assigned_to:[]};
  Object.defineProperty(db,'transaction',{value:async work=>work(db)});
  db.client.runner=builder=>({run:async()=>{
    const q=builder.toSQL(); queries.push(q);
    if(q.sql.includes('"users" as "u"')) return [{id:member,name:'Reception'},{id:other,name:'Sales'}].filter(row=>!q.sql.includes(' in (')||q.bindings.includes(row.id));
    if(q.method==='update') {Object.assign(contact,builder._single.update,{updated_at:new Date().toISOString()}); return [{...contact}];}
    if(q.bindings.includes(contactId)&&q.bindings.includes(owner)&&q.bindings.includes(company)) return {...contact};
    return undefined;
  }});
  const assignment=loadSource('src/app/services/contactAssignment.service.ts',{'@surefy/database':db,...errors});
  const scope=loadSource('src/app/http/middleware/accountScope.ts',{
    '@surefy/database':db,...errors,'../../services/contactAssignment.service':assignment,
    '../../models/phoneNumber.model':{findByPhoneNumberId:async value=>value===sender?{id:sender,user_id:owner,company_id:company}:null},
    '../../models/contact.model':{findOwnedByPhone:async()=>contact},
  });
  return {db,queries,contact,assignment,scope};
}
const plain=value=>JSON.parse(JSON.stringify(value));
const invoke=(middleware,req)=>new Promise(resolve=>middleware(req,{},resolve));

test('assignment validates flat UUID input, deduplicates IDs and rejects malformed/missing selections',()=>{
  const f=fixture();
  assert.deepEqual(plain(f.assignment.assignmentIds([member,member.toUpperCase()])),[member]);
  for(const value of [undefined,{},'',[[member]],[null],['invalid']]) assert.throws(()=>f.assignment.assignmentIds(value),/assigned_to/);
  assert.deepEqual(plain(f.assignment.assignmentIds(null)),[]);
  return f.db.destroy();
});

test('single ID adds idempotently; arrays replace; empty array and null clear; response identifies chat and sender',async()=>{
  const f=fixture();
  try {
    const save=value=>f.assignment.saveContactAssignment(owner,company,contactId,value);
    await save(member); await save(member); assert.deepEqual(plain(f.contact.assigned_to),[member]);
    await save(other); assert.deepEqual(plain(f.contact.assigned_to),[member,other]);
    const result=await save([other]); assert.deepEqual(plain(result.assigned_to),[other]);
    assert.equal(result.phone_number_id,sender); assert.equal(result.id,contactId);
    await save([]); assert.deepEqual(plain(f.contact.assigned_to),[]);
    await save(member); await save(null); assert.deepEqual(plain(f.contact.assigned_to),[]);
    const locks=f.queries.filter(q=>q.sql.includes('for update'));
    assert.equal(locks.length,7);
    assert.ok(locks.every(q=>[owner,company,contactId].every(v=>q.bindings.includes(v))&&q.sql.includes('"deleted_at" is null')));
  }finally{await f.db.destroy();}
});

test('foreign invitation/user IDs and foreign contacts cannot be assigned and do not update any row',async()=>{
  const f=fixture();
  try{
    await assert.rejects(f.assignment.saveContactAssignment(owner,company,contactId,[id(99)]),e=>e.statusCode===403);
    await assert.rejects(f.assignment.saveContactAssignment(owner,company,id(99),[member]),e=>e.statusCode===404);
    assert.equal(f.queries.filter(q=>q.method==='update').length,0);
    const sql=f.assignment.assignableMembers(owner,company).toSQL();
    for(const term of ['"t"."user_id" = "u"."id"','"t"."user_id" is null','"u"."company_id"','"t"."company_id"','"t"."invite_sent_by"','"u"."deleted_at" is null']) assert.ok(sql.sql.includes(term),term);
    for(const value of [owner,company,'accepted','active']) assert.ok(sql.bindings.includes(value));
  }finally{await f.db.destroy();}
});

test('contact edit normalizes scalar input; members cannot change their own assignment',async()=>{
  const f=fixture();
  try{
    const req={userId:owner,ownerId:owner,companyId:company,params:{id:contactId},body:{assigned_to:member}};
    assert.equal(await invoke(f.scope.accountAssignments,req),undefined); assert.deepEqual(plain(req.body.assigned_to),[member]);
    const denied=await invoke(f.scope.accountAssignments,{...req,userId:member}); assert.equal(denied.statusCode,403);
  }finally{await f.db.destroy();}
});

test('history and send guards revoke member access immediately after reassignment; owners retain access',async()=>{
  const f=fixture();
  try{
    for(const method of ['GET','POST']) {
      const req={method,userId:member,ownerId:owner,companyId:company,query:{phone_number_id:sender,leadNumber:'919999999999'},body:{phone_number_id:sender,to:'919999999999'}};
      f.contact.assigned_to=[member]; assert.equal(await invoke(f.scope.assignedConversation,req),undefined);
      f.contact.assigned_to=[other]; assert.equal((await invoke(f.scope.assignedConversation,req)).statusCode,404);
      assert.equal(await invoke(f.scope.assignedConversation,{...req,userId:owner}),undefined);
      const input=method==='GET'?'query':'body';
      assert.equal((await invoke(f.scope.assignedConversation,{...req,[input]:{...req[input],phone_number_id:id(99)}})).statusCode,404);
    }
  }finally{await f.db.destroy();}
});

test('assignment grants inbox and contacts navigation without changing explicit permissions',async()=>{
  const f=fixture();
  try {
    assert.deepEqual(plain(f.assignment.withAssignedInboxPermissions([],true)),['contact','inbox']);
    assert.deepEqual(plain(f.assignment.withAssignedInboxPermissions(['contacts','inbox','dashboard'],true)),['contacts','inbox','dashboard']);
    assert.deepEqual(plain(f.assignment.withAssignedInboxPermissions([],false)),[]);
  }finally{await f.db.destroy();}
});

test('real authenticated contact routes save selection and enforce the member inbox filter',async()=>{
  const f=fixture(), listed=[];
  const controller=loadSource('src/app/http/controllers/contact.controller.ts',{
    ...errors,'../../services/contactAssignment.service':f.assignment,
    '@surefy/utils/Controller':{tryCatchAsync:fn=>(req,res,next)=>Promise.resolve(fn(req,res)).catch(next),successResponse:(_req,res,_message,data)=>res.json({data})},
    '@surefy/utils/HttpStatusCode':{HttpStatusCode:{OK:200}},
    '@surefy/console/services/contact.service':{
      userAssignedContact:(contact,value,ownerId,companyId)=>f.assignment.saveContactAssignment(ownerId,companyId,contact,value),
      getContacts:async(ownerId,filters,phone,companyId)=>{
        listed.push({ownerId,filters,phone,companyId});
        return {contacts:!filters.onlyAssignedToUserId||f.contact.assigned_to.includes(filters.onlyAssignedToUserId)?[f.contact]:[],pagination:{total:1}};
      },
    },
  }).default;
  const next=(_req,_res,done)=>done();
  const optOut=new Proxy({},{get:(_target,key)=>key==='__esModule'?false:next});
  const route=loadSource('src/routes/contact.route.ts',{
    express,'../app/http/middleware/accountScope':f.scope,
    '@surefy/console/http/controllers/contact.controller':controller,
    '../app/http/controllers/contactOptOut.controller':optOut,
    '@surefy/middleware/plan.middleware':{checkPlanLimit:()=>next},
    '@surefy/middleware/jwtAuth.middleware':{requireRole:()=>next},
    '@surefy/middleware/upload.middleware':{uploadXLSXMiddleware:next},
  }).default;
  const app=express();app.use(express.json());app.use((req,_res,next)=>{Object.assign(req,{userId:req.headers['x-test-user']||owner,ownerId:owner,companyId:company});next();});app.use('/contacts',route);
  app.use((error,_req,res,_next)=>res.status(error.statusCode||500).json({message:error.message}));
  const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
  const url=`http://127.0.0.1:${server.address().port}`;
  try{
    const call=(path,options={})=>fetch(url+path,options);
    const picker=await (await call('/contacts/team/accepted')).json();assert.equal(picker.data[0].id,member);
    const saved=await call(`/contacts/${contactId}/assigned`,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({assigned_to:[member]})});
    const savedBody=await saved.json(); assert.equal(saved.status,200,JSON.stringify(savedBody));assert.deepEqual(savedBody.data.assigned_to,[member]);
    const inbox=await (await call(`/contacts/${sender}?read_status=all`,{headers:{'x-test-user':member}})).json();assert.equal(inbox.data.contacts[0].id,contactId);
    assert.equal(listed[0].ownerId,owner);assert.equal(listed[0].companyId,company);assert.equal(listed[0].filters.onlyAssignedToUserId,member);
    const unrelated=await (await call(`/contacts/${sender}?assigned_to=${member}`,{headers:{'x-test-user':other}})).json();assert.equal(unrelated.data.contacts.length,0);
    const invalid=await call(`/contacts/${contactId}/assigned`,{method:'PUT',headers:{'Content-Type':'application/json'},body:'{}'});assert.equal(invalid.status,400);
  }finally{await new Promise(resolve=>server.close(resolve));await f.db.destroy();}
});


test('login and permission refresh expose Inbox for assignments even when invite navigation is null',async()=>{
  const f=fixture();
  const scopes=[];
  let assignedCount=1;
  const database=table=>{
    const q={where(value){scopes.push({table,value});return q;},whereRaw(){return q;},whereNull(){return q;},count(){return q;},
      first:async()=>table==='contacts'?{count:assignedCount}:{invite_sent_by:owner,permission:null}};
    return q;
  };
  const user={id:member,email:'member@example.test',company_id:company,role:'member',status:'active'};
  try{
    const auth=loadSource('src/app/services/auth.service.ts',{
      ...errors,'@surefy/database':database,'./contactAssignment.service':f.assignment,
      '../models/user.model':{updateLastLogin:async()=>{}},
      '../models/company.model':{findById:async()=>({id:company,status:'active'})},
      '../models/userPlans.model':{getUserPlan:async()=>null},
      '../models/team.model':{findOne:async filter=>{assert.equal(filter.company_id,company);return {invite_sent_by:owner,permission:null};}},
    }).default;
    const session=await auth.createSession(user,'127.0.0.1','app.example.test');
    assert.equal(session.data.owner_id,owner);
    assert.deepEqual(plain(session.data.permissions),['contact','inbox']);
    const controller=loadSource('src/app/http/controllers/team.controller.ts',{
      '@surefy/database':database,'../../services/contactAssignment.service':f.assignment,
      '../../models/user.model':{findById:async()=>user},
      '@surefy/utils/Controller':{tryCatchAsync:fn=>fn,successResponse:(_req,_res,_message,data)=>data},
    }).default;
    const req={userId:member,ownerId:owner,companyId:company};
    assert.deepEqual(plain((await controller.getMyPermissions(req,{})).permissions),['contact','inbox']);
    assignedCount=0;
    assert.deepEqual(plain((await controller.getMyPermissions(req,{})).permissions),[]);
    assert.ok(scopes.filter(s=>s.table==='contacts').every(s=>s.value.user_id===owner&&s.value.company_id===company));
  }finally{await f.db.destroy();}
});
