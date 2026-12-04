const {test}=require('node:test');
const assert=require('node:assert/strict');
const {normalize,mapping}=require('../scripts/migrate-rsvp-contact-attributes.cjs');

test('migration preserves both conflicting date pairs using separately named attributes',()=>{
  const result=normalize({id:'contact',attributes:{'Check In Date':'24 Nov','Check Out Date':'28 Nov'},
    custom_fields:{'Check-in Date':'19 Nov 2026','Check-out Date':'22 Nov 2026'}});
  assert.deepEqual(result.attributes,{'Check In Date':'24 Nov','Check In Date (alternate)':'19 Nov 2026',
    'Check Out Date':'28 Nov','Check Out Date (alternate)':'22 Nov 2026'});
  assert.equal(result.alternates.length,2);
});

test('migration merges matching aliases and preserves values, JSON types and unnamed data',()=>{
  const result=normalize({attributes:{'Check-In Date':'20 Nov',zero:0,active:false,'':'BLOCKEDDD'},
    custom_fields:JSON.stringify({'Check In Date':'20 Nov',nested:{city:'Pune'},'order.total':12})});
  assert.deepEqual(result.attributes,{'Check In Date':'20 Nov',zero:0,active:false,'Unnamed Field':'BLOCKEDDD',nested:{city:'Pune'},'order.total':12});
  assert.equal(result.alternates.length,0);
});

test('migration is idempotent and keeps existing alternate names when preserving another value',()=>{
  const first=normalize({attributes:{'Check In Date':'24 Nov','Check In Date (alternate)':'18 Nov'},custom_fields:{'Check-in Date':'19 Nov'}});
  assert.equal(first.attributes['Check In Date (alternate)'],'18 Nov');
  assert.equal(first.attributes['Check In Date (alternate 2)'],'19 Nov');
  assert.deepEqual(normalize({attributes:first.attributes,custom_fields:{}}).attributes,first.attributes);
});

test('mapping migration changes field references while preserving literals, standard columns and fallbacks',()=>{
  const result=mapping({'1':{field:'contact.custom_fields.Check-in Date',fallbackValue:'Guest'},'2':{value:'Check-in Date'},
    '3':'source','4':'fullName','5':'Check-in Date','6':{field:'attributes.order.total'}},new Set(['source','Check-in Date']));
  assert.deepEqual(result,{'1':{field:'contact.attributes.Check In Date',fallbackValue:'Guest'},'2':{value:'Check-in Date'},
    '3':'source','4':'fullName','5':'contact.attributes.Check In Date','6':{field:'contact.attributes.order.total'}});
});

test('invalid field containers stop migration rather than discarding values',()=>{
  assert.throws(()=>normalize({attributes:[],custom_fields:{}}),/Invalid field object/);
  assert.throws(()=>normalize({attributes:'broken'}));
});
