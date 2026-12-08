require('ts-node/register');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), vm = require('node:vm'), ts = require('typescript');
const knex = require('knex');
const { campaignFailure } = require('../src/app/utils/campaignFailure');

test('known failures have actions, unknown failures preserve details, successes have no failure', () => {
 for (const [code,action] of [[190,'reconnect_whatsapp'],[131026,'check_contact'],[131049,'wait'],
  [131050,'review_opt_out'],[131042,'check_billing'],[132000,'edit_variables'],[132001,'edit_template'],
  ['SEND_OUTCOME_UNCONFIRMED','review_delivery'],['ETIMEDOUT','review_delivery']]) {
  const failure=campaignFailure('failed',code,null);
  assert.equal(failure.code,String(code));
  assert.equal(failure.action,action);
  assert.ok(failure.reason && failure.suggested_solution);
  assert.equal(failure.automatic_retry,false);
 }
 const unknown=campaignFailure('failed','NEW_CODE','Provider-specific detail');
 assert.equal(unknown.reason,'Provider-specific detail');
 assert.equal(unknown.action,'contact_support');
 assert.equal(campaignFailure('failed',null,null).code,'UNKNOWN');
 assert.equal(campaignFailure('failed','toString',null).action,'contact_support');
 for(const status of ['pending','sent','delivered','read','skipped']) {
  assert.equal(campaignFailure(status,'132000','stale error'),null);
 }
});

function model(file, db) {
 class BaseModel { constructor(table) { this.db=db;this.table=table; } query(){ return db(this.table); } }
 const exports={};
 vm.runInNewContext(ts.transpileModule(fs.readFileSync(file,'utf8'),{
  compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020,esModuleInterop:true},
 }).outputText,{exports,require:()=>({BaseModel})});
 return exports.default;
}

test('tag lookup scopes names and IDs to owner/company and excludes deleted tags', async () => {
 const db=knex({client:'pg'}), queries=[];
 db.client.runner=query=>({run:async()=>{queries.push(query.toSQL());return [];}});
 await model('src/app/models/contactTag.model.ts',db).findForCampaign('owner','company',['tag-id'],['vip']);
 const query=queries[0];
 for(const part of ['"user_id" = ?','"company_id" = ?','"deleted_at" is null','("id" in (?) or LOWER(TRIM(name)) = ANY(?))']) {
  assert.ok(query.sql.includes(part),query.sql);
 }
 assert.deepEqual(query.bindings,['owner','company','tag-id',['vip']]);
});

test('counts and message filters use one status partition and normalize PostgreSQL numeric results', async () => {
 const db=knex({client:'pg'}), queries=[];
 db.client.runner=query=>({run:async()=>{
  queries.push(query.toSQL());
  if(query.toSQL().sql.includes('AS total_count')) return {
   total_count:'6',pending_count:'1',sent_count:'1',delivered_count:'1',read_count:'1',failed_count:'1',skipped_count:'1',total_cost:'2.5',
  };
  if(query.toSQL().sql.includes('count(*) as "count"')) return {count:'0'};
  return [];
 }});
 const messages=model('src/app/models/campaignMessage.model.ts',db);
 const stats=await messages.getCampaignStats('campaign');
 assert.equal(stats.total_count,6);assert.equal(stats.total_cost,2.5);
 assert.equal(['pending','sent','delivered','read','failed','skipped'].reduce((sum,key)=>sum+stats[key+'_count'],0),6);
 await messages.getCampaignMessageStatus('campaign','read');
 const countSql=queries[0].sql;
 const cases=countSql.match(/CASE[\s\S]*?END/g);
 assert.equal(cases.length,6);
 assert.ok(cases.every(value=>value===cases[0]));
 assert.ok(cases[0].indexOf("'skipped'")<cases[0].indexOf("'failed'"));
 assert.ok(cases[0].includes("m.status::text IN ('sent', 'delivered', 'read')"));
 assert.ok(queries.slice(1).every(query=>query.sql.includes(cases[0])));
 await messages.failureMessageStats('campaign');
 assert.ok(queries.at(-1).sql.includes('AS error_code'));
 assert.ok(queries.at(-1).sql.includes('COALESCE(m.error_code::text, cm.error_code::text)'));
});
