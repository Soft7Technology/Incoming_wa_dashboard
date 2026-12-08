require('ts-node/register');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), vm = require('node:vm'), ts = require('typescript');
const background = require('./helpers/background-database.cjs');
class HttpError extends Error { constructor({message,details}) { super(message); this.details=details; } }
const customFields = {};
vm.runInNewContext(ts.transpileModule(fs.readFileSync('src/app/utils/contactCustomFields.ts','utf8'),{
 compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020,esModuleInterop:true},
}).outputText,{exports:customFields,require:()=>HttpError});
const campaignImage = {};
vm.runInNewContext(ts.transpileModule(fs.readFileSync('src/app/utils/campaignImage.ts','utf8'),{
 compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020,esModuleInterop:true},
}).outputText,{exports:campaignImage,URL,require:()=>HttpError});
const campaignDocument = {};
vm.runInNewContext(ts.transpileModule(fs.readFileSync('src/app/utils/campaignDocument.ts','utf8'),{
 compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020,esModuleInterop:true},
}).outputText,{exports:campaignDocument,URL,require:()=>HttpError});
const campaignContactName = {};
vm.runInNewContext(ts.transpileModule(fs.readFileSync('src/app/utils/campaignContactName.ts','utf8'),{
 compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020,esModuleInterop:true},
}).outputText,{exports:campaignContactName,require:()=>customFields});
function fixture({contacts=[], saved=contacts, excluded=[], wrongSender=false, tags=[], availableLists, components=[], campaignModel={}, messageModel={}}={}) {
  const writes=[], reads=[], contactBatches=[], usageCalls=[];
  const phone={id:'sender-db',phone_number_id:'payload-sender',user_id:wrongSender?'other':'u',company_id:'c'};
  const deps={
    uuid:require('uuid'),
    '../utils/campaignContactName':campaignContactName,
    '../utils/campaignFailure':require('../src/app/utils/campaignFailure'),
    '../utils/activePhone': require('./helpers/active-phone.cjs'),
    './contactOptOut.service':{excluded:async()=>new Set(excluded)},
    '../utils/campaignPhone':require('../src/app/utils/campaignPhone'),
    '../utils/campaignRecipients':require('../src/app/utils/campaignRecipients'),
    '../utils/contactCustomFields':customFields,
    '../utils/campaignImage':campaignImage,
    '../utils/campaignDocument':campaignDocument,
    './planUsage.service':{run:async(_user,feature,fn,amount=1)=>{usageCalls.push({feature,amount});writes.push(feature === 'Contact' ? 'contact-usage' : 'usage');return fn({});}},
    '../models/campaign.model':{create:async data=>{writes.push({campaign:data});return {id:'campaign',...data};},...campaignModel},
    '../models/campaignMessage.model':{bulkCreate:async data=>{writes.push({messages:data});},...messageModel},
    './contact.service':{getContactsByFilters:async(...args)=>{reads.push(['filters',...args]);return contacts;}},
    '../models/template.model':{findById:async()=>{reads.push('template');return {status:'APPROVED',components};}},
    '../models/contact.model':{findCampaignPhoneCandidates:async(...args)=>{reads.push(['candidates',...args]);return saved;},
      findWithFilters:()=>{throw Error('Unexpected redundant contact lookup');},
      bulkCreate:async data=>{contactBatches.push(data);writes.push('contacts');}},
    '../models/contactList.model':{findSelectedForPhone:async(...args)=>{reads.push(['lists',...args]);return availableLists ?? args[3].map(id=>({id}));}},
    '../models/contactTag.model':{findForCampaign:async(...args)=>{reads.push(['tags',...args]);return tags;}},
    '../models/phoneNumber.model':{findByPhoneNumberId:async()=>{reads.push('sender');return phone;}},
    '../../queues/campaignExecution.queue':{campaignExecutionQueue:{add:async()=>writes.push('queue')}},
  };
  const exports={};
  vm.runInNewContext(ts.transpileModule(fs.readFileSync('src/app/services/campaign.service.ts','utf8'),{
    compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020,esModuleInterop:true},
  }).outputText,{exports,Date,console:{log(){},warn(){}},require:name=>deps[name]||(name.includes('Error')?HttpError:{})});
  return {service:exports.default,writes,reads,contactBatches,usageCalls};
}
const payload={name:'Test',phone_number_id:'payload-sender',template_id:'template'};

test('attributes-only account resolves legacy mapping aliases from attributes and ignores retired values',()=>{
 const f=fixture();
 const account=customFields.ATTRIBUTES_ONLY_ACCOUNT;
 const contact={user_id:account.userId,company_id:account.companyId,
  attributes:{'Check In Date':'24 Nov','Check In Date (alternate)':'19 Nov',zero:0,active:false,'order.total':42},
  custom_fields:{'Check-in Date':'stale',zero:100}};
 const result=f.service.resolveTemplateVariables(contact,{
  '1':{field:'contact.custom_fields.Check-in Date'},'2':{field:'attributes.Check_In Date'},
  '3':{field:'contact.attributes.Check In Date (alternate)'},'4':{field:'custom_fields.zero'},
  '5':{field:'attributes.active'},'6':{field:'attributes.order.total'},
 });
 assert.deepEqual(JSON.parse(JSON.stringify(result)),{'1':'24 Nov','2':'24 Nov','3':'19 Nov','4':'0','5':'false','6':'42'});
});

function workerPayloadBuilder() {
 const exports={};
 const deps={
  '../../app/utils/campaignImage':campaignImage,
  '../../app/utils/campaignDocument':campaignDocument,
  bullmq:{Worker:class {on(){}}},
  '../campaignCapacity':{campaignCapacity:{},createCapacitySampler:()=>({})},
 };
 const js=ts.transpileModule(fs.readFileSync('src/queues/processors/campaignExecution.processor.ts','utf8'),{
  compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020,esModuleInterop:true},
 }).outputText;
 vm.runInNewContext(js+'\nexports.buildTemplatePayloadForTest = buildTemplatePayload;',{
  exports,require:name=>name.endsWith('/databaseAwareWorker')?background.processorFactory(deps):deps[name]||{},
  console:{log(){}},setInterval:()=>({unref(){}}),
 });
 return exports.buildTemplatePayloadForTest;
}

test('image attributes are snapshotted per recipient and used by both sending paths',async()=>{
 const components=[{type:'HEADER',format:'IMAGE'},{type:'BODY',text:'Hello {{1}}'}];
 const contacts=[
  {id:'image-a',name:'Alice',phone_number:'+919372597450',phone_number_id:'sender-db',attributes:{'Image URL':' https://example.com/a.jpg '}},
  {id:'image-b',name:'Bob',phone_number:'+919372597451',phone_number_id:'sender-db',custom_fields:{'Image URL':'https://example.com/b.jpg'}},
  {id:'image-c',name:'Carol',phone_number:'+919372597452',phone_number_id:'sender-db',attributes:{'Image URL':null}},
 ];
 const f=fixture({contacts,components});
 await f.service.createCampaign('u','c',{...payload,parameter_mapping:{
  '1':{field:'contact.name'},
  header_image_url:{field:'contact.attributes.Image URL',fallbackValue:'https://example.com/fallback.jpg'},
 },media_uploads:[{type:'image',media_id:'shared-media'}]});
 const messages=f.writes.find(row=>row.messages).messages;
 contacts[0].attributes['Image URL']='https://example.com/changed.jpg';
 const expected=['https://example.com/a.jpg','https://example.com/b.jpg','https://example.com/fallback.jpg'];
 const workerBuild=workerPayloadBuilder();
 for (const [i,message] of messages.entries()) {
  assert.equal(message.template_variables.header_image_url,expected[i]);
  for (const build of [workerBuild,f.service.buildTemplatePayload.bind(f.service)]) {
   const result=build({components},message.template_variables,[{type:'image',media_id:'shared-media'}]);
   assert.deepEqual(JSON.parse(JSON.stringify(result.components)),[
    {type:'header',parameters:[{type:'image',image:{link:expected[i]}}]},
    {type:'body',parameters:[{type:'text',text:contacts[i].name}]},
   ]);
  }
 }
});

test('missing or invalid contact images fail before campaign persistence and queueing',async()=>{
 for(const value of [undefined,null,'','  ','not-a-url','javascript:alert(1)','ftp://example.com/a.jpg',
  'https://user:password@example.com/a.jpg','https://example.com/bad image.jpg',42,false,{}]) {
  const f=fixture({components:[{type:'HEADER',format:'IMAGE'}],contacts:[{
   id:'invalid-image',phone_number:'+919372597458',phone_number_id:'sender-db',attributes:{image:value},
  }]});
  await assert.rejects(f.service.createCampaign('u','c',{...payload,send_immediately:true,
   parameter_mapping:{header_image_url:{field:'attributes.image'}}}),error=>{
    assert.equal(error.details.code,'CAMPAIGN_IMAGE_URL_INVALID');
    assert.equal(error.details.field,'parameter_mapping.header_image_url');
    assert.equal(error.details.contact_id,'invalid-image');return true;
   });
  assert.deepEqual(f.writes,[]);
 }
});

test('image mapping requires an IMAGE header before preparing recipients',async()=>{
 for(const components of [[],[{type:'HEADER',format:'TEXT'}],[{type:'HEADER',format:'VIDEO'}]]) {
  const f=fixture({components});
  await assert.rejects(f.service.createCampaign('u','c',{...payload,
   parameter_mapping:{header_image_url:{value:'https://example.com/a.jpg'}}}),
   error=>error.details.code==='CAMPAIGN_IMAGE_HEADER_REQUIRED');
  assert.deepEqual(f.writes,[]);
 }
});

test('both image builders retain fixed media compatibility and reject broken mapped images',()=>{
 const workerBuild=workerPayloadBuilder();
 const service=fixture().service;
 const template={components:[{type:'HEADER',format:'IMAGE',example:{header_handle:['https://example.com/sample.jpg']}}]};
 for(const build of [workerBuild,service.buildTemplatePayload.bind(service)]) {
  for(const [media,expected] of [
   [{type:'image',media_id:'id',url:'https://example.com/ignored.jpg'},{id:'id'}],
   [{type:'image',link:'https://example.com/link.jpg'},{link:'https://example.com/link.jpg'}],
   [{type:'image',url:'https://example.com/url.jpg'},{link:'https://example.com/url.jpg'}],
   [undefined,{link:'https://example.com/sample.jpg'}],
  ]) {
   assert.deepEqual(JSON.parse(JSON.stringify(build(template,{},media?[media]:[]).components[0].parameters[0].image)),expected);
  }
  assert.throws(()=>build(template,{header_image_url:null},[{type:'image',media_id:'id'}]),
   error=>error.details.code==='CAMPAIGN_IMAGE_URL_INVALID');
 }
});

test('document attributes are snapshotted per recipient and used in worker and test payloads',async()=>{
 const components=[{type:'HEADER',format:'DOCUMENT'},{type:'BODY',text:'Hello {{1}}'}];
 const contacts=[
  {id:'doc-a',name:'Alice',phone_number:'+919372597450',phone_number_id:'sender-db',attributes:{'Ticket PDF':' https://example.com/a.pdf?signature=one '}},
  {id:'doc-b',name:'Bob',phone_number:'+919372597451',phone_number_id:'sender-db',attributes:{'Ticket PDF':'https://example.com/download/second'}},
  {id:'doc-c',name:'Carol',phone_number:'+919372597452',phone_number_id:'sender-db',attributes:{}},
 ];
 const f=fixture({contacts,components});
 await f.service.createCampaign('u','c',{...payload,parameter_mapping:{
  '1':{field:'contact.name'},header_document_url:{field:'contact.attributes.Ticket PDF',fallbackValue:'https://example.com/fallback.pdf'},
 },media_uploads:[{type:'document',media_id:'shared',filename:'wrong-shared-name.pdf'}]});
 const messages=f.writes.find(row=>row.messages).messages;
 contacts[0].attributes['Ticket PDF']='https://example.com/changed.pdf';
 const expected=['https://example.com/a.pdf?signature=one','https://example.com/download/second','https://example.com/fallback.pdf'];
 for(const build of [workerPayloadBuilder(),f.service.buildTemplatePayload.bind(f.service)]) {
  for(const [i,message] of messages.entries()) {
   assert.equal(message.template_variables.header_document_url,expected[i]);
   assert.deepEqual(JSON.parse(JSON.stringify(build({components},message.template_variables,[{type:'document',media_id:'shared',filename:'wrong-shared-name.pdf'}]).components)),[
    {type:'header',parameters:[{type:'document',document:{link:expected[i]}}]},
    {type:'body',parameters:[{type:'text',text:contacts[i].name}]},
   ]);
  }
 }
});

test('missing or invalid document URLs fail before campaign persistence and sending',async()=>{
 for(const value of [undefined,null,'','  ','bad-url','file:///ticket.pdf','javascript:alert(1)',
  'https://user:password@example.com/a.pdf','https://example.com/bad document.pdf',42,false,{}]) {
  const f=fixture({components:[{type:'HEADER',format:'DOCUMENT'}],contacts:[{
   id:'invalid-doc',phone_number:'+919372597458',phone_number_id:'sender-db',attributes:{pdf:value},
  }]});
  await assert.rejects(f.service.createCampaign('u','c',{...payload,send_immediately:true,
   parameter_mapping:{header_document_url:{field:'attributes.pdf'}},media_uploads:[{type:'document',media_id:'shared'}]}),error=>{
    assert.equal(error.details.code,'CAMPAIGN_DOCUMENT_URL_INVALID');
    assert.equal(error.details.field,'parameter_mapping.header_document_url');
    assert.equal(error.details.contact_id,'invalid-doc');return true;
   });
  assert.deepEqual(f.writes,[]);
 }
});

test('document mappings require a DOCUMENT template before preparing recipients',async()=>{
 for(const components of [[],[{type:'HEADER',format:'TEXT'}],[{type:'HEADER',format:'IMAGE'}],[{type:'HEADER',format:'VIDEO'}]]) {
  const f=fixture({components});
  await assert.rejects(f.service.createCampaign('u','c',{...payload,
   parameter_mapping:{header_document_url:{value:'https://example.com/a.pdf'}}}),
   error=>error.details.code==='CAMPAIGN_DOCUMENT_HEADER_REQUIRED');
  assert.deepEqual(f.writes,[]);
 }
});

test('document builders preserve shared uploads and reject invalid mapped files without fallback',()=>{
 const template={components:[{type:'HEADER',format:'DOCUMENT',example:{header_handle:['https://example.com/sample.pdf']}}]};
 for(const build of [workerPayloadBuilder(),fixture().service.buildTemplatePayload.bind(fixture().service)]) {
  for(const [media,expected] of [
   [{type:'document',media_id:'id',url:'https://example.com/ignored.pdf',filename:'Ticket.pdf'},{id:'id',filename:'Ticket.pdf'}],
   [{type:'document',link:'https://example.com/link.pdf',name:'Booking.pdf'},{link:'https://example.com/link.pdf',filename:'Booking.pdf'}],
   [{type:'document',url:'https://example.com/url.pdf'},{link:'https://example.com/url.pdf'}],
   [undefined,{link:'https://example.com/sample.pdf'}],
  ]) assert.deepEqual(JSON.parse(JSON.stringify(build(template,{},media?[media]:[]).components[0].parameters[0].document)),expected);
  assert.throws(()=>build(template,{header_document_url:null},[{type:'document',media_id:'shared'}]),error=>error.details.code==='CAMPAIGN_DOCUMENT_URL_INVALID');
 }
});

test('document filenames support a common name and per-contact names in both sending paths',async()=>{
 const components=[{type:'HEADER',format:'DOCUMENT'}];
 const contacts=[
  {id:'name-a',phone_number:'+919372597450',phone_number_id:'sender-db',attributes:{file_image_url:'https://example.com/a.pdf',ticket_name:'Alice Ticket.pdf'}},
  {id:'name-b',phone_number:'+919372597451',phone_number_id:'sender-db',attributes:{file_image_url:'https://example.com/b.pdf',ticket_name:'Bob Ticket.pdf'}},
 ];
 for (const [mapping,names] of [
  [{value:'  Travel Ticket.pdf  '},['Travel Ticket.pdf','Travel Ticket.pdf']],
  [{field:'attributes.ticket_name'},['Alice Ticket.pdf','Bob Ticket.pdf']],
  [{field:'attributes.missing_name',fallbackValue:'Ticket.pdf'},['Ticket.pdf','Ticket.pdf']],
 ]) {
  const f=fixture({contacts,components});
  await f.service.createCampaign('u','c',{...payload,parameter_mapping:{
   header_document_url:{field:'contact.attributes.file_image_url'},header_document_filename:mapping,
  }});
  const messages=f.writes.find(row=>row.messages).messages;
  for(const [i,message] of messages.entries()) {
   assert.equal(message.template_variables.header_document_filename,names[i]);
   for(const build of [workerPayloadBuilder(),f.service.buildTemplatePayload.bind(f.service)]) {
    assert.deepEqual(JSON.parse(JSON.stringify(build({components},message.template_variables,[{type:'document',media_id:'shared',filename:'Unrelated.pdf'}]).components)),[
     {type:'header',parameters:[{type:'document',document:{link:contacts[i].attributes.file_image_url,filename:names[i]}}]},
    ]);
   }
  }
 }
});

test('invalid or missing mapped document filenames reject before persistence and queueing',async()=>{
 for(const value of [undefined,null,'','  ','../Ticket.pdf','folder\\Ticket.pdf','Ticket\n.pdf','Ticket\u0000.pdf','..','x'.repeat(256)]) {
  const f=fixture({components:[{type:'HEADER',format:'DOCUMENT'}],contacts:[{
   id:'invalid-name',phone_number:'+919372597450',phone_number_id:'sender-db',attributes:{filename:value},
  }]});
  await assert.rejects(f.service.createCampaign('u','c',{...payload,send_immediately:true,
   parameter_mapping:{header_document_filename:{field:'attributes.filename'}},media_uploads:[{type:'document',media_id:'shared'}]}),error=>{
    assert.equal(error.details.code,'CAMPAIGN_DOCUMENT_FILENAME_INVALID');
    assert.equal(error.details.contact_id,'invalid-name');return true;
   });
  assert.deepEqual(f.writes,[]);
 }
 for(const components of [[],[{type:'HEADER',format:'IMAGE'}],[{type:'HEADER',format:'VIDEO'}]]) {
  const f=fixture({components});
  await assert.rejects(f.service.createCampaign('u','c',{...payload,parameter_mapping:{header_document_filename:{value:'Ticket.pdf'}}}),
   error=>error.details.code==='CAMPAIGN_DOCUMENT_HEADER_REQUIRED' && error.details.field==='parameter_mapping.header_document_filename');
  assert.deepEqual(f.writes,[]);
 }
});

test('explicit document names override shared names and samples without changing image payloads',()=>{
 const f=fixture();
 for(const build of [workerPayloadBuilder(),f.service.buildTemplatePayload.bind(f.service)]) {
  const template={components:[{type:'HEADER',format:'DOCUMENT',example:{header_handle:['https://example.com/sample.pdf']}}]};
  for(const [uploads,media] of [
   [[{type:'document',media_id:'shared',name:'Old.pdf'}],{id:'shared'}],
   [[{type:'document',url:'https://example.com/shared.pdf',filename:'Old.pdf'}],{link:'https://example.com/shared.pdf'}],
   [[],{link:'https://example.com/sample.pdf'}],
  ]) {
   assert.deepEqual(JSON.parse(JSON.stringify(build(template,{header_document_filename:'  Invitation.pdf '},uploads).components[0].parameters[0].document)),{...media,filename:'Invitation.pdf'});
   assert.throws(()=>build(template,{header_document_filename:''},uploads),error=>error.details.code==='CAMPAIGN_DOCUMENT_FILENAME_INVALID');
  }
  const image=build({components:[{type:'HEADER',format:'IMAGE'}]},
   {header_image_url:'https://example.com/image.jpg',header_image_filename:'Invitation.jpg'},[{type:'image',filename:'Invitation.jpg'}]);
  assert.deepEqual(JSON.parse(JSON.stringify(image.components[0].parameters[0].image)),{link:'https://example.com/image.jpg'});
 }
});

test('imported date attributes resolve despite mapping capitalization and whitespace',async()=>{
 const contacts=['24 Nov','23 Nov'].map((checkout,index)=>({id:`date-${index}`,
  phone_number:`+91937259745${index}`,phone_number_id:'sender-db',custom_fields:{},
  attributes:{'Check-In Date':'20 Nov','Check-Out Date':checkout}}));
 const f=fixture({contacts});
 await f.service.createCampaign('u','c',{...payload,parameter_mapping:{
  '1':{field:'contact.custom_fields.Check-in Date'},
  '2':{field:'contact.attributes. check-out date '}}});
 const messages=f.writes.find(row=>row.messages).messages;
 assert.deepEqual(JSON.parse(JSON.stringify(messages.map(row=>row.template_variables))),[
  {'1':'20 Nov','2':'24 Nov'},{'1':'20 Nov','2':'23 Nov'}]);
});

test('ambiguous legacy case variants fail before persisting or queueing the campaign',async()=>{
 const f=fixture({contacts:[{id:'ambiguous',phone_number:'+919372597458',phone_number_id:'sender-db',
  attributes:{'Check-In Date':'20 Nov','Check-in Date':'21 Nov'}}]});
 await assert.rejects(f.service.createCampaign('u','c',{...payload,
  parameter_mapping:{'1':{field:'attributes.CHECK-IN DATE'}}}),/Ambiguous contact attribute/);
 assert.deepEqual(f.writes,[]);
});

test('create and preview reject unavailable lists before any contact writes or quota consumption',async()=>{
 for(const method of ['createCampaign','previewRecipients']) {
  const f=fixture({availableLists:[]});
  const listId='23860277-69cd-44c2-b557-08f00ecaf2cf';
  await assert.rejects(f.service[method]('u','c',{...payload,
   contact_filters:{list_ids:[listId],contactNumber:['+919372597458']}}),error=>{
    assert.equal(error.details.code,'CAMPAIGN_CONTACT_LIST_NOT_AVAILABLE');
    assert.equal(error.details.field,'contact_filters.list_ids');return true;
   });
  const lookup=f.reads.find(read=>Array.isArray(read));
  assert.deepEqual(JSON.parse(JSON.stringify(lookup)),['lists','u','c','sender-db',[listId]]);
  assert.deepEqual(f.writes,[]);
 }
});

test('repeated valid list IDs are checked once and accepted',async()=>{
 const listId='23860277-69cd-44c2-b557-08f00ecaf2cf';
 const f=fixture();
 await f.service.previewRecipients('u','c',{...payload,contact_filters:{list_ids:[listId,listId]}});
 assert.equal(f.reads.find(read=>Array.isArray(read))[4].length,1);
 assert.deepEqual(f.writes,[]);
});

test('over 150 direct recipients create a draft with pending messages and preview without writes',async()=>{
 const contacts=Array.from({length:151},(_,index)=>({id:'contact-'+index,
  phone_number:'+91987654'+String(index).padStart(4,'0'),country_code:'91',phone_number_id:'sender-db'}));
 const data={...payload,send_immediately:false,contact_filters:{contactNumber:contacts.map(c=>c.phone_number)}};
 const f=fixture({contacts});
 const campaign=await f.service.createCampaign('u','c',data);
 assert.equal(campaign.status,'draft');
 assert.equal(campaign.scheduled_at,null);
 assert.equal(campaign.total_recipients,151);
 const messages=f.writes.find(w=>w.messages).messages;
 assert.equal(messages.length,151);
 assert.ok(messages.every(m=>m.status==='pending'&&m.campaign_id===campaign.id));
 assert.equal(f.writes.includes('queue'),false);
 const preview=fixture({contacts});
 assert.equal((await preview.service.previewRecipients('u','c',data)).total_recipients,151);
 assert.deepEqual(preview.writes,[]);
});

test('contact lists can create drafts for 3000 recipients',async()=>{
 const contacts=Array.from({length:3000},(_,index)=>({id:'contact-'+index,
  phone_number:'+91987654'+String(index).padStart(4,'0'),country_code:'91',phone_number_id:'sender-db'}));
 const f=fixture({contacts});
 const campaign=await f.service.createCampaign('u','c',{...payload,send_immediately:false,
  contact_filters:{list_ids:['23860277-69cd-44c2-b557-08f00ecaf2cf']}});
 assert.equal(campaign.status,'draft');
 assert.equal(campaign.total_recipients,3000);
 assert.equal(f.writes.find(w=>w.messages).messages.length,3000);
 assert.equal(f.writes.includes('queue'),false);
});

test('contact-prefixed custom fields and legacy attributes resolve independently into worker parameters', async()=>{
 const checks=['Hello','Welcome'];
 const contacts=checks.map((check,index)=>({
  id:`contact-${index}`,phone_number:`+91937259745${index}`,phone_number_id:'sender-db',
  custom_fields:index === 0 ? {check} : {},attributes:index === 1 ? {check} : {},
 }));
 const f=fixture({contacts});
 await f.service.createCampaign('u','c',{...payload,parameter_mapping:{
  '1':{field:'contact.custom_fields.check'},'2':{field:'contact.custom_fields.check'},
 }});
 const messages=f.writes.find(w=>w.messages).messages;
 const exports={};
 const deps={
  '../../app/utils/campaignImage':campaignImage,
  'bullmq':{Worker:class {on(){}}},
  '../campaignCapacity':{campaignCapacity:{},createCapacitySampler:()=>({})},
 };
 const js=ts.transpileModule(fs.readFileSync('src/queues/processors/campaignExecution.processor.ts','utf8'),{
  compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020,esModuleInterop:true},
 }).outputText;
 vm.runInNewContext(js+'\nexports.buildTemplatePayloadForTest = buildTemplatePayload;',{
  exports,require:name=>name.endsWith('/databaseAwareWorker')?background.processorFactory(deps):deps[name]||{},console:{log(){}},setInterval:()=>({unref(){}}),
 });
 for (const [index,message] of messages.entries()) {
  assert.equal(message.contact_id,contacts[index].id);
  const result=exports.buildTemplatePayloadForTest({name:'ordersw',language:'en_US',components:[
   {type:'HEADER',format:'IMAGE'},
   {type:'BODY',text:'Hiii {{1}} HOw are you doing {{2}}\nLooking forward'},
  ]},message.template_variables,[{type:'image',link:'https://example.com/image.jpg'}]);
  assert.deepEqual(JSON.parse(JSON.stringify(result.components)),[
   {type:'header',parameters:[{type:'image',image:{link:'https://example.com/image.jpg'}}]},
   {type:'body',parameters:[{type:'text',text:checks[index]},
    {type:'text',text:checks[index]}]},
  ]);
 }
});

test('nested contact fields retain exact dotted keys, fallback rules and own-property lookup',()=>{
 const contact={name:'Parth',source:'manual',custom_fields:{
  check:'Hello','Company name':'Soft7','order.total':42,order:{total:99,paid:false},
 },attributes:{address:{city:'Pune'},count:0}};
 const f=fixture();
 const variables=f.service.resolveTemplateVariables(contact,{
  '1':{field:'contact.custom_fields.Company name'},'2':{field:'contact.custom_fields.order.total'},
  '3':{field:'custom_fields.order.total'},'4':{field:'contact.custom_fields.order.paid'},
  '5':{field:'contact.attributes.address.city'},'6':{field:'contact.attributes.count'},
  '7':{field:'contact.custom_fields.unknown',fallbackValue:'Guest'},
  '8':'contact.custom_fields.check','9':{field:'contact.source'},
  '10':{field:'contact.custom_fields.toString',fallbackValue:'safe'},
  '11':{field:'attributes.address.city'},'12':{field:'custom_fields.order.paid'},
 });
 assert.deepEqual(JSON.parse(JSON.stringify(variables)),{
  '1':'Soft7','2':'42','3':'42','4':'false','5':'Pune','6':'0','7':'Guest',
  '8':'Hello','9':'manual','10':'safe','11':'Pune','12':'false',
 });
});

test('JSON-encoded contact fields resolve per recipient using attributes when the custom field is absent',async()=>{
 const contacts=[{check:'Hello',amount:0,active:false,'order.total':42},
  JSON.stringify({check:'Welcome',amount:12,active:true,'order.total':99}),{}].map((custom_fields,index)=>({
  id:`contact-${index}`,phone_number:`+91937259745${index}`,phone_number_id:'sender-db',custom_fields,
  attributes:JSON.stringify({check:'legacy',address:{city:`City ${index}`}}),
 }));
 const f=fixture({contacts});
 await f.service.createCampaign('u','c',{...payload,parameter_mapping:{
  '1':{field:'contact.custom_fields.check',fallbackValue:'Guest'},
  '2':{field:'custom_fields.amount'},'3':{field:'contact.custom_fields.active'},
  '4':{field:'custom_fields.order.total'},'5':{field:'contact.attributes.address.city'},
  '6':{field:'attributes.address.city'},'7':'check',
 }});
 const variables=f.writes.find(w=>w.messages).messages.map(message=>message.template_variables);
 assert.deepEqual(JSON.parse(JSON.stringify(variables)),[
  {'1':'Hello','2':'0','3':'false','4':'42','5':'City 0','6':'City 0','7':'Hello'},
  {'1':'Welcome','2':'12','3':'true','4':'99','5':'City 1','6':'City 1','7':'Welcome'},
  {'1':'legacy','2':null,'3':null,'4':null,'5':'City 2','6':'City 2','7':'legacy'},
 ]);
 assert.equal(typeof contacts[1].custom_fields,'string','resolution must not mutate stored contacts');
});

test('recipient preview exposes each contact custom field object for dynamic mapping',async()=>{
 const contacts=[{check:'Hello'},JSON.stringify({check:'Welcome'})].map((custom_fields,index)=>({
  id:`contact-${index}`,phone_number:`+91937259745${index}`,phone_number_id:'sender-db',custom_fields,
  attributes:JSON.stringify({city:`City ${index}`}),
 }));
 const f=fixture({contacts});
 const result=await f.service.previewRecipients('u','c',payload);
 assert.deepEqual(JSON.parse(JSON.stringify(result.contacts.map(contact=>contact.custom_fields))),[
  {check:'Hello'},{check:'Welcome'},
 ]);
 assert.deepEqual(JSON.parse(JSON.stringify(result.contacts.map(contact=>contact.attributes))),[
  {city:'City 0'},{city:'City 1'},
 ]);
 assert.equal(f.writes.length,0);
});

test('custom fields and attributes use recipient-specific fallback with predictable precedence',async()=>{
 const contacts=[
  {custom_fields:{check:'Custom',zero:0,flag:false,empty:'',nullable:null,nested:{value:'custom nested'},'order.total':42},
   attributes:{check:'Attribute',zero:99,flag:true,empty:'replacement',nullable:'From attributes',nested:{value:'attribute nested'},'order.total':99}},
  {custom_fields:{},attributes:{check:'Second contact',nested:{value:'second nested'},'order.total':12}},
  {custom_fields:null,attributes:null},
 ].map((fields,index)=>({id:`contact-${index}`,phone_number:`+91937259745${index}`,phone_number_id:'sender-db',...fields}));
 const f=fixture({contacts});
 await f.service.createCampaign('u','c',{...payload,parameter_mapping:{
  '1':{field:'contact.custom_fields.check',fallbackValue:'Guest'},
  '2':{field:'attributes.check'},'3':{field:'contact.attributes.check'},
  '4':{field:'custom_fields.zero'},'5':{field:'custom_fields.flag'},'6':{field:'custom_fields.empty'},
  '7':{field:'custom_fields.nullable'},'8':{field:'contact.custom_fields.nested.value'},
  '9':{field:'custom_fields.order.total'},'10':{field:'attributes.missing',fallbackValue:'Default'},
  '11':'nullable',
 }});
 assert.deepEqual(JSON.parse(JSON.stringify(f.writes.find(w=>w.messages).messages.map(m=>m.template_variables))),[
  {'1':'Custom','2':'Attribute','3':'Attribute','4':'0','5':'false','6':'','7':'From attributes',
   '8':'custom nested','9':'42','10':'Default','11':'From attributes'},
  {'1':'Second contact','2':'Second contact','3':'Second contact','4':null,'5':null,'6':null,'7':null,
   '8':'second nested','9':'12','10':'Default','11':'nullable'},
  {'1':'Guest','2':null,'3':null,'4':null,'5':null,'6':null,'7':null,'8':null,'9':null,'10':'Default','11':'nullable'},
 ]);
 const reverse=f.service.resolveTemplateVariables({custom_fields:{check:'Custom'},attributes:{}},{
  '1':{field:'attributes.check'},'2':{field:'contact.attributes.check'},
 });
 assert.deepEqual(JSON.parse(JSON.stringify(reverse)),{'1':'Custom','2':'Custom'});
});

test('malformed referenced custom fields report the contact before campaign writes',async()=>{
 for(const custom_fields of ['{broken','[]']) {
  const f=fixture({contacts:[{id:'bad-contact',phone_number:'+919372597458',phone_number_id:'sender-db',custom_fields}]});
  await assert.rejects(f.service.createCampaign('u','c',{...payload,send_immediately:true,
   parameter_mapping:{'1':{field:'contact.custom_fields.check'}}}),/Contact bad-contact custom_fields must/);
  assert.equal(f.writes.length,0);
 }
 const f=fixture({contacts:[{id:'contact',name:'Alice',phone_number:'+919372597458',
  phone_number_id:'sender-db',attributes:'{unused'}]});
 await f.service.createCampaign('u','c',{...payload,parameter_mapping:{'1':{field:'contact.name'}}});
 assert.equal(f.writes.find(w=>w.messages).messages[0].template_variables['1'],'Alice');
});

test('campaign mappings resolve dynamic columns, custom fields, literals and missing-value fallbacks', async()=>{
 const contact={id:'contact',name:'NK',phone_number:'+919372597458',phone_number_id:'sender-db',source:'import',
  custom_fields:{tier:'gold',balance:0,active:false,'Company name':'Soft7'},attributes:{city:'Pune'}};
 const f=fixture({contacts:[contact]});
 await f.service.createCampaign('u','c',{...payload,parameter_mapping:{
  '1':'fullName','2':'source','3':'tier','4':{field:'custom_fields.balance',fallbackValue:'missing'},
  '5':{field:'custom_fields.active'},'6':{field:'custom_fields.unknown',fallbackValue:'Guest'},
  '7':{value:'name'},'8':'2','9':{field:'attributes.city'},'10':'vb_phoneno',
  '11':{field:'custom_fields.Company name'},'12':{fallbackValue:'Default'},
 }});
 assert.deepEqual(JSON.parse(JSON.stringify(f.writes.find(w=>w.messages).messages[0].template_variables)),{
  '1':'NK','2':'import','3':'gold','4':'0','5':'false','6':'Guest','7':'name','8':'2',
  '9':'Pune','10':'+919372597458','11':'Soft7','12':'Default',
 });
});

test('campaign name mapping preserves existing values and falls back for null or missing names', async()=>{
 const contacts=['Alice',null,undefined,''].map((name,index)=>({
  id:`contact-${index}`,phone_number:`+91937259745${index}`,phone_number_id:'sender-db',
  ...(name === undefined ? {} : {name}),
 }));
 const f=fixture({contacts});
 await f.service.createCampaign('u','c',{...payload,parameter_mapping:{
  '1':{field:'contact.name',fallbackValue:'Guest'},
 }});
 assert.deepEqual(Array.from(f.writes.find(w=>w.messages).messages,message=>message.template_variables['1']),
  ['Alice','Guest','Guest','']);
});

test('campaigns without fallbacks save null for missing values and still queue immediately', async()=>{
 const contacts=['Alice',null,undefined,'',0,false].map((name,index)=>({
  id:`contact-${index}`,phone_number:`+91937259745${index}`,phone_number_id:'sender-db',
  ...(name === undefined ? {} : {name}),custom_fields:{company:null},
 }));
 const f=fixture({contacts});
 const campaign=await f.service.createCampaign('u','c',{...payload,send_immediately:true,parameter_mapping:{
  '1':{field:'contact.name'},'2':{field:'contact.name',fallbackValue:null},
  '3':'fullName','4':{field:'custom_fields.company'},'5':{field:'attributes.missing'},
  '6':{field:'contact.name',fallbackValue:''},
 }});
 const messages=JSON.parse(JSON.stringify(f.writes.find(w=>w.messages).messages));
 assert.equal(campaign.total_recipients,6);
 assert.equal(campaign.status,'scheduled');
 assert.equal(f.writes.at(-1),'queue');
 for (const key of ['1','2','3']) {
  assert.deepEqual(messages.map(message=>message.template_variables[key]),['Alice',null,null,'','0','false']);
 }
 for (const message of messages) {
  assert.equal(message.template_variables['4'],null);
  assert.equal(message.template_variables['5'],null);
 }
 assert.deepEqual(messages.map(message=>message.template_variables['6']),['Alice','','','','0','false']);
});

test('campaign test payload preserves resolved null template parameters',()=>{
 const f=fixture();
 const variables=f.service.resolveTemplateVariables({name:null},{
  '1':{field:'contact.name'},'2':{field:'custom_fields.missing',fallbackValue:'Guest'},'3':{value:''},
 });
 const result=f.service.buildTemplatePayload({name:'test',language:'en',components:[{type:'BODY',text:'Hi {{1}} {{2}} {{3}}'}]},variables);
 assert.deepEqual(JSON.parse(JSON.stringify(result.components[0].parameters)),[
  {type:'text',text:null},{type:'text',text:'Guest'},{type:'text',text:''},
 ]);
});

test('invalid parameter mappings reject before contact writes', async()=>{
 for (const mapping of [[], 'bad', {'1':null}, {'1':{field:'name',value:'literal'}}, {'1':{field:123}},
  {'1':{field:'name',fallbackValue:123}}, {'1':{field:null}}, {'1':{value:null}}]) {
  const f=fixture();
  await assert.rejects(f.service.createCampaign('u','c',{...payload,parameter_mapping:mapping}),/parameter_mapping/);
  assert.equal(f.writes.length,0);
 }
});

test('recipient preview counts unique list matches for the sender, excluding opt-outs, without writes', async()=>{
 const contacts=[
  {id:'first',name:'First',phone_number:'+919372597458',phone_number_id:'sender-db'},
  {id:'duplicate',phone_number:'+919372597458',phone_number_id:'sender-db'},
  {id:'blocked',phone_number:'+919372597459',phone_number_id:'sender-db'},
  {id:'foreign',phone_number:'+919372597460',phone_number_id:'other-sender'},
 ];
 const f=fixture({contacts,excluded:['919372597459']});
 const result=await f.service.previewRecipients('u','c',{phone_number_id:'payload-sender',contact_filters:{list_ids:['23860277-69cd-44c2-b557-08f00ecaf2cf']}});
 assert.equal(result.total_recipients,1);
 assert.equal(result.contacts[0].id,'first');
 assert.equal(result.contacts[0].recipient_number,'919372597458');
 assert.equal(f.writes.length,0);
});

test('preview returns zero matches and previews external numbers without creating contacts',async()=>{
 const empty=fixture();
 assert.equal((await empty.service.previewRecipients('u','c',payload)).total_recipients,0);
 const external=fixture();
 const result=await external.service.previewRecipients('u','c',{...payload,contact_filters:{contactNumber:['+919372597458']}});
 assert.equal(result.total_recipients,1);
 assert.equal(result.contacts[0].id,null);
 assert.equal(external.writes.length,0);
 const filtered=fixture();
 assert.equal((await filtered.service.previewRecipients('u','c',{...payload,contact_filters:{contactNumber:['+919372597458'],list_ids:['23860277-69cd-44c2-b557-08f00ecaf2cf']}})).total_recipients,0);
 assert.equal(filtered.writes.length,0);
});
test('empty filter matches reject campaign before writes or queueing',async()=>{
 const f=fixture();
 await assert.rejects(f.service.createCampaign('u','c',{...payload,send_immediately:true}),error=>{
  assert.match(error.message,/Campaign cannot be created: no contacts match/);
  assert.equal(error.details.code,'CAMPAIGN_NO_MATCHING_CONTACTS');return true;
 });
 assert.equal(f.writes.length,0);
});
test('explicit numbers reuse contacts connected to the payload sender',async()=>{
 const contact={id:'contact',phone_number:'9372597458',country_code:'91',phone_number_id:'sender-db'};
 const f=fixture({contacts:[contact]});
 const campaign=await f.service.createCampaign('u','c',{...payload,contact_filters:{contactNumber:['9372597458']}});
 assert.equal(campaign.phone_number_id,'payload-sender');
 assert.equal(campaign.total_recipients,1);
 assert.equal(f.writes.includes('contacts'),false);
 const lookup=f.reads.find(read=>Array.isArray(read)&&read[0]==='candidates');
 assert.equal(lookup[1],'u');assert.equal(lookup[2],'c');assert.equal(lookup[4],'sender-db');
 assert.equal(f.writes.find(w=>w.messages).messages[0].contact_id,'contact');
});
test('selected numbers not matching filters return a specific campaign error',async()=>{
 const contact={id:'contact',phone_number:'+919372597458',country_code:'91',phone_number_id:'sender-db'};
 const tagId='87af00e3-cdf0-4c59-9950-143dbadf5ebc';
 const f=fixture({saved:[contact],contacts:[],tags:[{id:tagId,name:'VIP'}]});
 await assert.rejects(f.service.createCampaign('u','c',{...payload,contact_filters:{contactNumber:['+919372597458'],tag_ids:[tagId]}}),/none of the selected contact numbers match/);
 assert.equal(f.writes.length,0);
});
test('unknown tags cannot fall back to sending to all contacts',async()=>{
 const f=fixture({contacts:[{phone_number:'+919372597458'}]});
 await assert.rejects(f.service.createCampaign('u','c',{...payload,contact_filters:{tags:['missing']}}),/selected contact tags/);
 assert.equal(f.writes.length,0);
});

test('preview and creation resolve tag UUIDs and normalized names to the same scoped filter',async()=>{
 const id='87af00e3-cdf0-4c59-9950-143dbadf5ebc';
 const contacts=[{id:'contact',name:'Alice',phone_number:'+919372597458',phone_number_id:'sender-db'}];
 for(const contact_filters of [{tags:[' VIP ']},{tags:[id]},{tag_ids:[id]}, {tag_ids:[id],tags:['vip',id]}]) {
  for(const preview of [false,true]) {
   const f=fixture({contacts,tags:[{id,name:'VIP'}]});
   const result=await f.service.createCampaign('u','c',{...payload,contact_filters},preview);
   assert.equal(result.total_recipients,1);
   assert.deepEqual(Array.from(f.reads.find(row=>row[0]==='filters')[3].tag_ids),[id]);
   assert.deepEqual(f.reads.find(row=>row[0]==='tags').slice(1,3),['u','c']);
   if(preview) assert.deepEqual(f.writes,[]);
  }
 }
});

test('malformed and partially unavailable tag selections fail before contact creation or sends',async()=>{
 const id='87af00e3-cdf0-4c59-9950-143dbadf5ebc';
 for(const contact_filters of [{tags:'VIP'}, {tags:[{}]}, {tags:[' ']}, {tag_ids:['bad']},
  {tags:['VIP','missing']}, {tag_ids:[id],tags:['missing']}]) {
  const f=fixture({tags:[{id,name:'VIP'}]});
  await assert.rejects(f.service.createCampaign('u','c',{...payload,
   contact_filters:{...contact_filters,contactNumber:['+919372597458']}}));
  assert.deepEqual(f.writes,[]);
  assert.ok(!f.reads.some(row=>row[0]==='filters' || row[0]==='candidates'));
 }
});

test('contact name aliases use a real imported name and never a phone placeholder',async()=>{
 const f=fixture();
 for(const field of ['name','fullName','contact.name','contact.fullName','contactName','contact_name','Contact Name']) {
  for(const attributes of [{fullName:'Alice'},JSON.stringify({'Contact Name':'Alice'})]) {
   assert.equal(f.service.resolveTemplateVariables({name:'+91 93725 97458',attributes},
    {'1':{field,fallbackValue:'Guest'}})['1'],'Alice');
  }
  assert.equal(f.service.resolveTemplateVariables({name:'9372597458'},
   {'1':{field,fallbackValue:'Guest'}})['1'],'Guest');
  assert.equal(f.service.resolveTemplateVariables({name:'Alice',attributes:{fullName:'Old Name'}},
   {'1':{field,fallbackValue:'9372597458'}})['1'],'Alice');
 }
 const preview=await f.service.previewRecipients('u','c',{phone_number_id:'payload-sender',
  contact_filters:{contactNumber:['+919372597458']}});
 assert.equal(preview.contacts[0].name,null);
 assert.deepEqual(f.writes,[]);
});

test('failure rows and grouped stats share guidance; progress survives a removed completed job',async()=>{
 const stats={total_count:4,pending_count:0,sent_count:1,delivered_count:0,read_count:1,failed_count:1,skipped_count:1,total_cost:0};
 const f=fixture({campaignModel:{findById:async()=>({id:'campaign',status:'completed',total_recipients:4})},
  messageModel:{getCampaignStats:async()=>stats,getDeferredCount:async()=>0,
   failureMessageStats:async()=>[{error_code:'132000',error_message:'Wrong variable count',total:'1'}],
   getCampaignMessageStatus:async()=>({data:[
    {status:'failed',errorCode:'132000',errorMessage:'Wrong variable count'},
    {status:'read',errorCode:'132000',errorMessage:'Old error'},
   ],pagination:{total:2}})}});
 const rows=await f.service.getCampaignMessagesInfo('campaign');
 assert.equal(rows.data[0].failure.action,'edit_variables');
 assert.equal(rows.data[0].failure.automatic_retry,false);
 assert.equal(rows.data[1].failure,null);
 const summary=await f.service.getCampaignStats('campaign');
 assert.equal(summary.failure_breakdown[0].total,1);
 assert.deepEqual(summary.failure_breakdown[0].failure,rows.data[0].failure);
 assert.equal(summary.progress_percentage,100);
 const progress=await f.service.getCampaignProgress('campaign');
 assert.equal(progress.progress_percentage,100);
 assert.equal(progress.processed_count,4);
 assert.equal(progress.skipped_count,1);
});
test('opted-out recipients and a sender owned by another user cannot create a campaign',async()=>{
 const f=fixture({contacts:[{phone_number:'+919372597458',phone_number_id:'sender-db'}],excluded:['919372597458']});
 await assert.rejects(f.service.createCampaign('u','c',payload),/all matching contacts have opted out/);
 assert.equal(f.writes.length,0);
 const other=fixture({wrongSender:true});
 await assert.rejects(other.service.createCampaign('u','c',payload),/sending phone number is not connected/);
 assert.equal(other.writes.length,0);
});

test('contacts connected to another sender cannot create a campaign',async()=>{
 const f=fixture({contacts:[{id:'other',phone_number:'+919372597458',phone_number_id:'other-sender'}]});
 await assert.rejects(f.service.createCampaign('u','c',payload),/no contacts match.*selected sending phone number/);
 assert.equal(f.writes.length,0);
});

test('integration receipt commits after recipient writes and before queueing; receipt failure never queues', async()=>{
 const contacts=[{id:'contact',phone_number:'+919372597458',phone_number_id:'sender-db'}];
 const f=fixture({contacts});
 await f.service.createCampaign('u','c',{...payload,send_immediately:true},false,async(campaign)=>{
  assert.equal(campaign.id,'campaign');
  assert.ok(f.writes.some(w=>w.messages));
  assert.ok(!f.writes.includes('queue'));
  f.writes.push('receipt');
 });
 assert.ok(f.writes.indexOf('receipt') < f.writes.indexOf('queue'));
 const failed=fixture({contacts});
 await assert.rejects(failed.service.createCampaign('u','c',{...payload,send_immediately:true},false,async()=>{throw Error('Receipt failed');}),/Receipt failed/);
 assert.ok(!failed.writes.includes('queue'));
});


test('3000 direct recipients retain draft and automatic-send behavior without redundant reads',async()=>{
 const contacts=Array.from({length:3000},(_,i)=>({id:'contact-'+i,name:'Person '+i,
  phone_number:'+91987654'+String(i).padStart(4,'0'),country_code:'91',phone_number_id:'sender-db'}));
 for(const send_immediately of [false,true]) {
  const f=fixture({contacts});
  const campaign=await f.service.createCampaign('u','c',{...payload,send_immediately,
   parameter_mapping:{'1':'fullName'},contact_filters:{contactNumber:contacts.map(c=>c.phone_number)}});
  assert.equal(campaign.total_recipients,3000);
  assert.equal(campaign.status,send_immediately?'scheduled':'draft');
  assert.equal(f.writes.includes('queue'),send_immediately);
  assert.equal(f.reads.filter(r=>Array.isArray(r)&&r[0]==='candidates').length,1);
  assert.equal(f.contactBatches.length,0);
  const messages=f.writes.find(w=>w.messages).messages;
  assert.equal(messages.length,3000);assert.equal(messages[2999].template_variables['1'],'Person 2999');
 }
});

test('repeated direct entries are looked up once and produce one recipient',async()=>{
 const contact={id:'one',phone_number:'+919372597458',country_code:'91',phone_number_id:'sender-db'};
 const f=fixture({contacts:[contact]});
 const campaign=await f.service.createCampaign('u','c',{...payload,
  contact_filters:{contactNumber:Array(3000).fill(contact.phone_number)}});
 assert.equal(campaign.total_recipients,1);
 assert.equal(f.reads.find(r=>Array.isArray(r)&&r[0]==='candidates')[3].length,1);
 assert.equal(f.writes.find(w=>w.messages).messages.length,1);
});

test('missing contacts are inserted in bounded batches with one contact quota reservation',async()=>{
 const contacts=Array.from({length:501},(_,i)=>({id:'new-'+i,
  phone_number:'+91987654'+String(i).padStart(4,'0'),country_code:'91',phone_number_id:'sender-db'}));
 const f=fixture({contacts,saved:[]});
 const campaign=await f.service.createCampaign('u','c',{...payload,send_immediately:true,
  contact_filters:{contactNumber:contacts.map(c=>c.phone_number)}});
 assert.equal(campaign.total_recipients,501);
 assert.deepEqual(f.contactBatches.map(b=>b.length),[200,200,101]);
 assert.deepEqual(f.usageCalls.filter(c=>c.feature==='Contact'),[{feature:'Contact',amount:501}]);
 assert.equal(f.writes.at(-1),'queue');
});

test('trunk-prefixed national input includes the normalized identity in the candidate lookup',async()=>{
 const contact={id:'uk',phone_number:'+447391166058',country_code:'44',phone_number_id:'sender-db'};
 const f=fixture({contacts:[contact]});
 const campaign=await f.service.createCampaign('u','c',{...payload,country_code:'GB',
  contact_filters:{contactNumber:['07391166058']}});
 assert.equal(campaign.total_recipients,1);assert.equal(f.contactBatches.length,0);
 assert.ok(f.reads.find(r=>Array.isArray(r)&&r[0]==='candidates')[3].includes('+447391166058'));
});
