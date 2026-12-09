const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadSource } = require('./helpers/background-database.cjs');
const renderer = loadSource('src/app/utils/automationTemplate.ts', { './automationFlow': {
  fail: (_, message) => { throw new Error(message); }, object: value => value,
} });
const id = '12345678-1234-1234-1234-123456789012';
const phone = { id: 'phone', user_id: 'owner', company_id: 'company', waba_id: 'waba' };
const record = { id, name: 'welcome', language: 'en', components: [
  { type: 'HEADER', format: 'DOCUMENT' }, { type: 'BODY', text: 'Hello {{1}}' },
  { type: 'BUTTONS', buttons: [{ type: 'URL', url: 'https://example.com/{{1}}' }] },
] };
function fixture(found = record) {
  const calls = [];
  const query = { where(value) { calls.push(value); return this; }, whereNull(value) { calls.push(value); return this; },
    first: async () => found, orderBy() { return this; }, select: async () => [record] };
  return { calls, node: loadSource('src/app/services/chatbot/whatsappTemplateNode.ts', {
    '@surefy/exceptions/HTTP400Error': class extends Error { constructor({message}) { super(message); } },
    '@surefy/database': () => query, '../../models/phoneNumber.model': { findByPhoneNumberId: async () => phone },
    '../../utils/automationTemplate': renderer,
  }) };
}
test('template variables resolve literal and session values and reject missing or prototype paths', () => {
  const { node } = fixture();
  const values = node.resolveTemplateVariables({ 'body.1': 'Hello {{customer.name}}', 'button.0.1': 42 }, { customer: { name: 'Ada' } });
  assert.equal(values['body.1'], 'Hello Ada');
  assert.equal(values['button.0.1'], 42);
  assert.throws(() => node.resolveTemplateVariables({ 'body.1': '{{missing}}' }), /Missing/);
  assert.throws(() => node.resolveTemplateVariables({ 'body.1': '{{constructor}}' }), /Missing/);
});
test('picker scopes to sender owner/company and returns renderer field keys', async () => {
  const { node, calls } = fixture();
  await assert.rejects(node.approvedChatbotTemplates('other', 'company', 'phone'), /account/);
  const rows = await node.approvedChatbotTemplates('owner', 'company', 'phone');
  assert.equal(rows[0].variables.map(v => v.key).join(','), 'header.media_url,body.1,button.0.1');
  assert.equal(calls[0].status, 'APPROVED'); assert.equal(calls[0].waba_id, 'waba');
});
test('sending rechecks approval and WABA and renders body, document and URL parameters', async () => {
  const { node, calls } = fixture();
  const result = await node.prepareChatbotTemplate(phone, id, {
    'body.1': 'Ada', 'header.media_url': 'https://example.com/ticket.pdf', 'button.0.1': 'ticket-42',
  });
  assert.equal(result.template.components[0].parameters[0].document.link, 'https://example.com/ticket.pdf');
  assert.equal(result.template.components[1].parameters[0].text, 'Ada');
  assert.equal(calls[0].company_id, 'company'); assert.equal(calls[0].status, 'APPROVED');
  await assert.rejects(fixture(null).node.prepareChatbotTemplate(phone, id, {}), /not approved/);
  await assert.rejects(node.prepareChatbotTemplate(phone, id, { 'body.1': 'Ada' }), /header.media_url/);
});
test('template nodes use the engine message chain and advance to the next node', async () => {
  const { node } = fixture(); const updates = [];
  const engine = loadSource('src/app/services/chatbot/engine/executeNode.ts', {
    '../whatsappTemplateNode': node,
    '../templateButtonRouting': loadSource('src/app/services/chatbot/templateButtonRouting.ts'),
    '@surefy/console/app/models/chatSession.model': { update: async (...args) => updates.push(args) },
    '@surefy/console/utils': { buildResponse: async () => ({ type: 'text', text: 'Next message' }) },
  });
  const currentNode = { id: 'a', data: { key: 'whatsApp-template', attributes: { template_id: id, variables: { 'body.1': '{{name}}' } } } };
  const next = { id: 'b', data: { key: '@whatsapp/send-text-message' } };
  const result = await engine.executeNode({ bot: { nodes: [currentNode, next], edges: [{ source: 'a', target: 'b' }] },
    session: { id: 'session', variables: { name: 'Ada' } }, currentNode });
  assert.equal(result.messages[0].type, 'template'); assert.equal(result.messages[0].variables['body.1'], 'Ada');
  assert.equal(result.messages[1].text, 'Next message'); assert.ok(updates.length);
});

test('chatbot template sender uses validated normal sending and does not drop template payload', async () => {
  const { node } = fixture(); let sent;
  const service = loadSource('src/app/services/message.service.ts', {
    '@surefy/console/models/phoneNumber.model': { findByPhoneNumberId: async () => phone },
    '../utils/activePhone': { assertActivePhone() {} },
    './chatbot/whatsappTemplateNode': node,
  }).default;
  service.sendMessage = async (payload, options) => { sent = {payload,options}; return {id:'sent'}; };
  const result = await service.sendChatBotMessage('phone','919876543210', {type:'template',template_id:id,variables:{
    'body.1':'Ada','header.media_url':'https://example.com/a.pdf','button.0.1':'42',
  }});
  assert.equal(result.id,'sent'); assert.equal(sent.payload.template.name,'welcome');
  assert.equal(sent.payload.company_id,'company'); assert.equal(sent.options.templateRecord.id,id);
  assert.equal(sent.options.source,'chatbot');
});
