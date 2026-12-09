const {test}=require('node:test');
const assert=require('node:assert/strict');
const {loadSource}=require('./helpers/background-database.cjs');
const routing=loadSource('src/app/services/chatbot/templateButtonRouting.ts');
const choices=loadSource('src/app/services/chatbot/interactiveChoice.ts',{'./templateButtonRouting':routing});
const renderer=loadSource('src/app/utils/automationTemplate.ts',{'./automationFlow':{fail:(_,m)=>{throw Error(m)},object:x=>x}});
const id='12345678-1234-1234-1234-123456789012';
const phone={id:'phone',user_id:'owner',company_id:'company',waba_id:'waba'};
const record={id,name:'choices',language:'en',components:[{type:'BODY',text:'Choose'},
 {type:'BUTTONS',buttons:[{type:'URL',text:'Website',url:'https://example.com'}, {type:'QUICK_REPLY',text:'Sales'}, {type:'QUICK_REPLY',text:'Support'}]}]};
function templateHelper(){
 const query={where(){return this},whereNull(){return this},first:async()=>record,orderBy(){return this},select:async()=>[record]};
 return loadSource('src/app/services/chatbot/whatsappTemplateNode.ts',{'@surefy/database':()=>query,
  '../../models/phoneNumber.model':{findByPhoneNumberId:async()=>phone},'../../utils/automationTemplate':renderer,'./templateButtonRouting':routing});
}
function graph(){
 const node={id:'template',data:{key:'whatsApp-template',attributes:{template_id:id,buttons:[
  {id:'sales',index:1,type:'quick_reply'},{id:'support',index:2,type:'quick_reply'}]}}};
 const end=id=>({id,data:{key:'@whatsapp/send-text-message',attributes:{text:id}}});
 return {node,bot:{nodes:[node,end('sales-target'),end('support-target'),end('default-target')],edges:[
  {source:node.id,target:'default-target',sourceHandle:'default'},
  {source:node.id,target:'sales-target',sourceHandle:'sales'},
  {source:node.id,target:'support-target',data:{sourceHandle:'support'}}]}};
}
function runtime(){
 const updates=[],executed=[];
 const sessions={update:async(id,change)=>updates.push(change)};
 const engine=loadSource('src/app/services/chatbot/engine/executeNode.ts',{
  '../whatsappTemplateNode':templateHelper(),'../templateButtonRouting':routing,
  '@surefy/console/app/models/chatSession.model':sessions,
  '@surefy/console/utils':{buildResponse:async n=>{executed.push(n.id);return {type:'text',text:n.id}}}});
 const menu=loadSource('src/app/services/chatbot/flows/menu.flow.ts',{
  '@surefy/console/app/models/chatSession.model':sessions,
  '@surefy/console/services/chatbot/engine/executeNode':engine,'../interactiveChoice':choices});
 return {engine,menu,updates,executed};
}
test('template waits, sends indexed quick-reply payloads and executes only the clicked edge',async()=>{
 const {node,bot}=graph(),r=runtime(),session={id:'session',current_node_id:node.id,variables:{}};
 const response=await r.engine.executeNode({bot,session,currentNode:node});
 assert.equal(response.type,'template');assert.equal(r.executed.length,0);
 assert.equal(r.updates.at(-1).current_node_id,node.id);assert.ok(!r.updates.some(x=>x.active===false));
 const sent=await templateHelper().prepareChatbotTemplate(phone,id,{},response.button_payloads);
 assert.deepEqual(Array.from(sent.template.components,c=>c.index),['1','2']);
 for(const [index,target] of [['1','sales-target'],['2','support-target']]){
  const payload=sent.template.components.find(c=>c.index===index).parameters[0].payload;
  assert.equal(choices.resolveInteractiveEdge(bot,node.id,payload,'wrong label').target,target);
  r.executed.length=0;
  const result=await r.menu.menuFlow({bot,session,incomingId:payload,incomingText:'button title'});
  assert.deepEqual(r.executed,[target]);assert.equal(result.text,target);
 }
});
test('canonical handles use full button positions; URL, invalid and duplicate bindings fail',async()=>{
 const {node,bot}=graph();delete node.data.attributes.buttons;
 const p=routing.templateButtonPayloads(node,[{source:node.id,target:'x',sourceHandle:'qr_2'}]);
 assert.equal(Object.keys(p).join(','),'2');
 await assert.rejects(templateHelper().prepareChatbotTemplate(phone,id,{}, {'0':'bad'}),/approved quick reply/);
 await assert.rejects(templateHelper().prepareChatbotTemplate(phone,id,{}, {'9':'bad'}),/approved quick reply/);
 await assert.rejects(templateHelper().prepareChatbotTemplate(phone,id,{}, {'1':'x'.repeat(129)}));
 assert.throws(()=>routing.templateButtonPayloads(node,[{source:node.id,sourceHandle:'unknown'}]),/index/);
 assert.throws(()=>routing.templateButtonPayloads(node,[{source:node.id,sourceHandle:'qr_1'},{source:node.id,sourceHandle:'qr_1'}]),/one outgoing edge/);
 node.data.attributes.buttons=[{id:'url',index:0,type:'URL'}];
 assert.throws(()=>routing.templateButtonPayloads(node,[{source:node.id,sourceHandle:'url'}]),/Only quick-reply/);
 const picker=await templateHelper().approvedChatbotTemplates('owner','company','phone');
 assert.deepEqual(Array.from(picker[0].quick_reply_buttons,b=>[b.id,b.index]),[['qr_1',1],['qr_2',2]]);
});
test('payloads are source/template scoped and stale, ambiguous or disconnected choices never select another branch',()=>{
 const {node,bot}=graph();
 const payload=routing.templateButtonPayloads(node,bot.edges)['1'];
 const second=JSON.parse(JSON.stringify(node));second.id='other-template';bot.nodes.push(second);
 bot.edges.push({source:second.id,target:'support-target',sourceHandle:'sales'});
 assert.equal(choices.resolveInteractiveEdge(bot,second.id,payload).target,'sales-target');
 assert.notEqual(routing.templateReplyPayload(second,'sales'),payload);
 const stale=JSON.parse(JSON.stringify(bot));stale.nodes[0].data.attributes.template_id='different-template';
 assert.equal(choices.resolveInteractiveEdge(stale,node.id,payload),undefined);
 assert.equal(choices.resolveInteractiveEdge({...bot,edges:[]},node.id,payload),undefined);
 assert.equal(choices.resolveInteractiveEdge({...bot,edges:[...bot.edges,bot.edges[1]]},node.id,payload),undefined);
 assert.equal(choices.resolveInteractiveEdge(bot,node.id,payload+'invalid','Sales'),undefined);
});
test('templates without button branches retain automatic default continuation',async()=>{
 const {node,bot}=graph(),r=runtime();bot.edges=bot.edges.slice(0,1);
 const response=await r.engine.executeNode({bot,session:{id:'s'},currentNode:node});
 assert.deepEqual(r.executed,['default-target']);assert.equal(response.messages[0].type,'template');
});
test('unmatched template payload does not start a keyword chatbot',async()=>{
 const {node,bot}=graph();let keywordLookups=0,flows=0;
 const service=loadSource('src/app/services/chatbot/chatbot.service.ts',{
  nodemailer:{createTransport:()=>({})},'./templateButtonRouting':routing,'./interactiveChoice':choices,
  '@surefy/console/app/models/chatSession.model':{findActiveByPhoneNumberId:async()=>({chatbot_id:'bot',current_node_id:node.id})},
  './runtimeBot':{getRuntimeBot:async(_phone,id)=>{if(!id)keywordLookups++;return bot}},
  './flow.route':{flowRouter:async()=>{flows++}}});
 await service.handleIncomingMessageChatBot('phone',{from:'recipient',button:{payload:'chatbot-template:stale',text:'start'}},'Test');
 assert.equal(keywordLookups,0);assert.equal(flows,0);
});
test('message service retains button payload components in the validated send',async()=>{
 let sent;const helper=templateHelper();
 const service=loadSource('src/app/services/message.service.ts',{
  '@surefy/console/models/phoneNumber.model':{findByPhoneNumberId:async()=>phone},
  '../utils/activePhone':{assertActivePhone(){}},'./chatbot/whatsappTemplateNode':helper}).default;
 service.sendMessage=async(data)=>{sent=data;return {id:'message'}};
 await service.sendChatBotMessage('phone','recipient',{type:'template',template_id:id,variables:{},button_payloads:{'1':'opaque-choice'}});
 assert.equal(sent.template.components[0].sub_type,'quick_reply');
 assert.equal(sent.template.components[0].parameters[0].payload,'opaque-choice');
});

test('unconnected quick replies use a reserved payload rather than triggering a keyword', async()=>{
 const result=await templateHelper().prepareChatbotTemplate(phone,id,{}, {'1':'connected'});
 const unconnected=result.template.components.find(c=>c.index==='2');
 assert.equal(unconnected.parameters[0].payload,'chatbot-template:unconnected');
 const {node,bot}=graph();assert.equal(choices.resolveInteractiveEdge(bot,node.id,unconnected.parameters[0].payload,'Sales'),undefined);
});
