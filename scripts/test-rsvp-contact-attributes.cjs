'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {Client}=require('pg');
async function run(){
  const url=new URL(process.env.CONTACT_ATTRIBUTES_DATABASE_URL);
  const db=new Client({connectionString:url.href,ssl:url.hostname.endsWith('render.com')?{rejectUnauthorized:true}:undefined,connectionTimeoutMillis:15000});
  await db.connect();
  const schema='rsvp_attribute_test_'+crypto.randomUUID().replaceAll('-','');
  try{
    await db.query('BEGIN');
    await db.query(`CREATE SCHEMA "${schema}"`);
    await db.query(`CREATE TABLE "${schema}".contacts(id int PRIMARY KEY,user_id uuid,company_id uuid,attributes jsonb,custom_fields jsonb)`);
    await db.query(`CREATE TABLE "${schema}".columns(id int PRIMARY KEY,user_id uuid,company_id uuid,label text,deleted_at timestamptz)`);
    const sql=fs.readFileSync(path.join(__dirname,'rsvp-contact-attributes.sql'),'utf8').replaceAll('public.',`"${schema}".`);
    await db.query(sql);
    const scope=['b673e9ea-51ad-4b44-887f-8ae9abec078e','290a584d-2ec0-4846-bdeb-a2d93670fa5e'];
    const table=`"${schema}".contacts`;
    let row=(await db.query(`INSERT INTO ${table} VALUES(1,$1,$2,$3,$4) RETURNING *`,[...scope,JSON.stringify({'Check-in Date':'20 Nov',zero:0,active:false,'':'BLOCKEDDD'}),JSON.stringify({meal:'Veg'})])).rows[0];
    assert.deepEqual(row.attributes,{'Check In Date':'20 Nov',zero:0,active:false,'Unnamed Field':'BLOCKEDDD',meal:'Veg'});
    assert.deepEqual(row.custom_fields,{});
    row=(await db.query(`UPDATE ${table} SET attributes=$1,custom_fields=$1 WHERE id=1 RETURNING *`,[JSON.stringify({...row.attributes,'Check-In Date':'21 Nov'})])).rows[0];
    assert.equal(row.attributes['Check In Date'],'21 Nov');assert.equal(Object.keys(row.attributes).filter(k=>k.startsWith('Check')).length,1);
    row=(await db.query(`UPDATE ${table} SET custom_fields=$1 WHERE id=1 RETURNING *`,[JSON.stringify({'Check In Date':null})])).rows[0];
    assert.equal(row.attributes['Check In Date'],null);assert.deepEqual(row.custom_fields,{});
    await db.query('SAVEPOINT conflicting_write');
    await assert.rejects(db.query(`UPDATE ${table} SET attributes=$1,custom_fields=$2 WHERE id=1`,[JSON.stringify({Date:1}),JSON.stringify({Date:2})]),/Conflicting values/);
    await db.query('ROLLBACK TO SAVEPOINT conflicting_write');
    row=(await db.query(`INSERT INTO ${table} VALUES(2,$1,$2,$3,$4) RETURNING *`,[crypto.randomUUID(),scope[1],JSON.stringify({'Check-in Date':'20 Nov'}),JSON.stringify({keep:'unchanged'})])).rows[0];
    assert.deepEqual(row.attributes,{'Check-in Date':'20 Nov'});assert.deepEqual(row.custom_fields,{keep:'unchanged'});
    row=(await db.query(`INSERT INTO ${table} VALUES(3,$1,$2,$3,$4) RETURNING *`,[...scope,JSON.stringify(JSON.stringify({'Check-Out Date':'22 Nov'})),'{}'])).rows[0];
    assert.deepEqual(row.attributes,{'Check Out Date':'22 Nov'});
    const columns=`"${schema}".columns`;
    row=(await db.query(`INSERT INTO ${columns} VALUES(1,$1,$2,'Check-in date',NULL) RETURNING *`,scope)).rows[0];
    assert.equal(row.label,'Check In Date');
    await db.query('SAVEPOINT duplicate_column');
    await assert.rejects(db.query(`INSERT INTO ${columns} VALUES(2,$1,$2,'check_in date',NULL)`,scope),/already exists/);
    await db.query('ROLLBACK TO SAVEPOINT duplicate_column');
    await db.query('ROLLBACK');
    console.log('PASS: PostgreSQL trigger preserves values, normalizes aliases, accepts legacy imports/edits and JSON strings, rejects conflicting edits, isolates other users. All fixtures rolled back.');
  }finally{await db.query('ROLLBACK').catch(()=>{});await db.end();}
}
run().catch(e=>{console.error(e.message);process.exitCode=1;});
