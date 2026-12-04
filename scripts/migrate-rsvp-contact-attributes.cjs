'use strict';
// Explicit one-account migration. No app connection settings or message rows change.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),vm=require('node:vm');
const {isDeepStrictEqual:equal}=require('node:util');
const {Client}=require('pg');
const ts=require('typescript');
const fields={};
class InputError extends Error{constructor({message}){super(message);}}
vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname,'../src/app/utils/contactCustomFields.ts'),'utf8'),{
  compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020,esModuleInterop:true},
}).outputText,{exports:fields,require:()=>InputError});
const {userId:uid,companyId:cid}=fields.ATTRIBUTES_ONLY_ACCOUNT;
const canonical=fields.canonicalContactAttributeName;
function object(value){const result=typeof value==='string'?JSON.parse(value):value??{};if(!result||typeof result!=='object'||Array.isArray(result))throw Error('Invalid field object');return result;}
function normalize(row){
  const groups=new Map();
  for(const [source,obj] of [['attributes',object(row.attributes)],['custom_fields',object(row.custom_fields)]]){
    for(const [key,value] of Object.entries(obj)){const name=canonical(key);const group=groups.get(name)||[];group.push({source,key,value});groups.set(name,group);}
  }
  const result={},alternates=[];
  for(const [name,entries] of groups){
    entries.sort((a,b)=>Number(b.key===name)-Number(a.key===name)||Number(a.source==='custom_fields')-Number(b.source==='custom_fields'));
    const meaningful=entries.filter(e=>e.value!==null&&e.value!=='');
    const values=[];for(const entry of meaningful.length?meaningful:entries)if(!values.some(e=>equal(e.value,entry.value)))values.push(entry);
    Object.defineProperty(result,name,{value:values[0].value,enumerable:true,configurable:true});
    for(let i=1;i<values.length;i++){
      let suffix=i,alternate;
      do{alternate=name+(suffix===1?' (alternate)':` (alternate ${suffix})`);suffix++;}while(groups.has(alternate)||Object.hasOwn(result,alternate));
      Object.defineProperty(result,alternate,{value:values[i].value,enumerable:true,configurable:true});
      alternates.push({contactId:row.id,field:name,alternateField:alternate,value:values[i].value});
    }
  }
  return {attributes:result,alternates};
}
function fieldPath(value,known){
  if(typeof value!=='string')return value;
  const match=/^(?:contact\.)?(?:custom_fields|attributes)\.(.+)$/.exec(value);
  if(match)return 'contact.attributes.'+canonical(match[1]);
  const builtins=new Set(['id','name','phone_number','email','source','status','country_code','fullName','vb_phoneno']);
  if(known.has(value)&&!builtins.has(value))return 'contact.attributes.'+canonical(value);
  return value;
}
function mapping(value,known){
  if(value==null)return value;
  const parsed=object(value),result={};
  for(const [key,entry] of Object.entries(parsed)){
    Object.defineProperty(result,key,{value:typeof entry==='string'?fieldPath(entry,known):entry&&typeof entry==='object'&&typeof entry.field==='string'?{...entry,field:fieldPath(entry.field,known)}:entry,enumerable:true});
  }
  return result;
}
const without=(row,keys)=>Object.fromEntries(Object.entries(row).filter(([key])=>!keys.includes(key)));
async function migrate(){
  const url=new URL(process.env.CONTACT_ATTRIBUTES_DATABASE_URL);
  const label=url.hostname==='154.210.206.153'&&url.pathname==='/console_db'?'live':
    url.hostname==='dpg-dc27t4qfngtc73al9lhg-a.ohio-postgres.render.com'&&url.pathname==='/rsvp_whatsapp_data'?'render':null;
  if(!label)throw Error('Unexpected destination database');
  const apply=process.argv.includes('--apply');
  const db=new Client({connectionString:url.href,ssl:label==='render'?{rejectUnauthorized:true}:undefined,connectionTimeoutMillis:15000,
    application_name:'rsvp_attributes_only_migration',options:'-c statement_timeout=120000 -c lock_timeout=5000'});
  await db.connect();
  const root=path.resolve('tmp/contact-attributes',label+'-'+new Date().toISOString().replaceAll(/[:.]/g,'-'));
  fs.mkdirSync(root,{recursive:true});
  try{
    await db.query(apply?'BEGIN':'BEGIN READ ONLY');
    if(apply)await db.query("SELECT pg_advisory_xact_lock(hashtextextended('rsvp-attributes-only',0))");
    const account=(await db.query('SELECT id,email,company_id,status FROM public.users WHERE id=$1',[uid])).rows[0];
    if(account?.email!=='Operations@thersvpdesk.com'||account.company_id!==cid)throw Error('Account identity mismatch');
    const lock=apply?' FOR UPDATE':'';
    const contacts=(await db.query('SELECT * FROM public.contacts WHERE user_id=$1 AND company_id=$2 ORDER BY id'+lock,[uid,cid])).rows;
    const columns=(await db.query('SELECT * FROM public.columns WHERE user_id=$1 AND company_id=$2 ORDER BY id'+lock,[uid,cid])).rows;
    const campaigns=(await db.query('SELECT * FROM public.campaigns WHERE user_id=$1 AND company_id=$2 ORDER BY id'+lock,[uid,cid])).rows;
    fs.writeFileSync(path.join(root,'before.json'),JSON.stringify({account,contacts,columns,campaigns}));
    const expected=new Map(),updates=[],alternates=[],known=new Set(columns.map(c=>c.label));
    for(const row of contacts){
      for(const obj of [object(row.attributes),object(row.custom_fields)])for(const key of Object.keys(obj))known.add(key);
      const normalized=normalize(row);expected.set(row.id,normalized.attributes);alternates.push(...normalized.alternates);
      if(!equal(row.attributes,normalized.attributes)||!equal(row.custom_fields,{}))updates.push({id:row.id,attributes:normalized.attributes});
    }
    const columnUpdates=columns.filter(c=>c.label!==canonical(c.label)).map(c=>({id:c.id,label:canonical(c.label)}));
    const campaignUpdates=[];
    for(const row of campaigns){
      const parameter_mapping=mapping(row.parameter_mapping,known);
      let contact_filters=row.contact_filters;
      if(contact_filters?.attributes)contact_filters={...contact_filters,attributes:normalize({attributes:contact_filters.attributes}).attributes};
      if(!equal(row.parameter_mapping,parameter_mapping)||!equal(row.contact_filters,contact_filters))campaignUpdates.push({id:row.id,parameter_mapping,contact_filters});
    }
    const report={database:label,account,totalContacts:contacts.length,contactsToUpdate:updates.length,columnsToUpdate:columnUpdates.length,campaignMappingsToUpdate:campaignUpdates.length,alternates,startedAt:new Date().toISOString(),applied:false};
    fs.writeFileSync(path.join(root,'plan.json'),JSON.stringify(report,null,2));
    if(!apply){await db.query('ROLLBACK');console.log(JSON.stringify({...report,reportPath:root},null,2));return;}
    const [functions,trigger]=fs.readFileSync(path.join(__dirname,'rsvp-contact-attributes.sql'),'utf8').split('-- TRIGGER INSTALL');
    await db.query(functions);
    for(let i=0;i<updates.length;i+=200){
      const batch=updates.slice(i,i+200);
      const changed=await db.query(`UPDATE public.contacts c SET attributes=x.attributes,custom_fields='{}'::jsonb FROM jsonb_to_recordset($1::jsonb) x(id uuid,attributes jsonb) WHERE c.id=x.id AND c.user_id=$2 AND c.company_id=$3`,[JSON.stringify(batch),uid,cid]);
      if(changed.rowCount!==batch.length)throw Error('Contact update count mismatch');
    }
    for(const column of columnUpdates)await db.query('UPDATE public.columns SET label=$1 WHERE id=$2 AND user_id=$3 AND company_id=$4',[column.label,column.id,uid,cid]);
    for(const campaign of campaignUpdates)await db.query('UPDATE public.campaigns SET parameter_mapping=$1::jsonb,contact_filters=$2::jsonb WHERE id=$3 AND user_id=$4 AND company_id=$5',[
      campaign.parameter_mapping==null?null:JSON.stringify(campaign.parameter_mapping),campaign.contact_filters==null?null:JSON.stringify(campaign.contact_filters),campaign.id,uid,cid]);
    await db.query(trigger);
    const after=(await db.query('SELECT * FROM public.contacts WHERE user_id=$1 AND company_id=$2 ORDER BY id',[uid,cid])).rows;
    if(after.length!==contacts.length)throw Error('Concurrent contact insertion detected; retry migration');
    for(let i=0;i<after.length;i++){
      const row=after[i];
      if(!equal(row.attributes,expected.get(row.id))||!equal(row.custom_fields,{}))throw Error('Contact field verification failed: '+row.id);
      if(!equal(without(row,['attributes','custom_fields']),without(contacts[i],['attributes','custom_fields'])))throw Error('Unrelated contact data changed: '+row.id);
    }
    const columnsAfter=(await db.query('SELECT * FROM public.columns WHERE user_id=$1 AND company_id=$2 ORDER BY id',[uid,cid])).rows;
    if(columnsAfter.length!==columns.length||columnsAfter.some((c,i)=>c.label!==canonical(columns[i].label)||!equal(without(c,['label']),without(columns[i],['label']))))throw Error('Column verification failed');
    const campaignsAfter=(await db.query('SELECT * FROM public.campaigns WHERE user_id=$1 AND company_id=$2 ORDER BY id',[uid,cid])).rows;
    if(campaignsAfter.length!==campaigns.length)throw Error('Concurrent campaign creation; retry migration');
    for(let i=0;i<campaignsAfter.length;i++){
      const row=campaignsAfter[i],expectedRow=campaignUpdates.find(c=>c.id===row.id)||campaigns[i];
      if(!equal(row.parameter_mapping,expectedRow.parameter_mapping)||!equal(row.contact_filters,expectedRow.contact_filters)||
        !equal(without(row,['parameter_mapping','contact_filters']),without(campaigns[i],['parameter_mapping','contact_filters'])))throw Error('Campaign verification failed');
    }
    report.verifiedContacts=after.length;report.customFieldsRemaining=after.filter(c=>Object.keys(c.custom_fields).length).length;
    report.unchangedContactDataVerified=true;report.unchangedCampaignDataVerified=true;
    report.backupSha256=crypto.createHash('sha256').update(fs.readFileSync(path.join(root,'before.json'))).digest('hex');
    await db.query('COMMIT');report.applied=true;report.committedAt=new Date().toISOString();
    fs.writeFileSync(path.join(root,'verification.json'),JSON.stringify(report,null,2));
    console.log(JSON.stringify({...report,reportPath:root},null,2));
  }catch(e){await db.query('ROLLBACK').catch(()=>{});throw e;}finally{await db.end();}
}
module.exports={normalize,mapping,fieldPath};
if(require.main===module||process.env.RUN_CONTACT_ATTRIBUTES_MIGRATION==='true')migrate().catch(e=>{console.error('MIGRATION_FAILED',e.message);process.exitCode=1;});
