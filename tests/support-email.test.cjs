const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const crypto = require('node:crypto');
function load(file, dependencies = {}) {
  const exports = {};
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: 1, target: 7, esModuleInterop: true } }).outputText;
  vm.runInNewContext(code, { exports, process, console, require: id => {
    if (id in dependencies) return dependencies[id];
    if (id === 'nodemailer' || id === 'node:crypto') return require(id);
    if (id.includes('companySuspensionAccess')) return {};
    if (id.includes('exceptions/')) return class extends Error {};
    if (id.endsWith('HttpStatusCode')) return { HttpStatusCode: {} };
    throw Error('Unexpected dependency ' + id);
  }});
  return exports;
}
const { createSupportTicketNotifier } = load('src/app/services/supportEmail.service.ts');
const env = { SUPPORT_EMAIL_ENABLED: 'true', SUPPORT_SMTP_HOST: 'smtp.zoho.in', SUPPORT_SMTP_PORT: '465',
  SUPPORT_SMTP_SECURE: 'true', SUPPORT_SMTP_USER: 'helpdesk@example.test', SUPPORT_SMTP_PASS: 'test-only',
  SMTP_USER: 'unrelated@example.test', SMTP_PASS: 'must-not-use' };
const ticket = { id: crypto.randomUUID(), name: 'A guest', email: 'guest@example.test', subject: 'Import issue', message: '<script>literal text</script>', channel: 'ticket' };
test('support uses its own SMTP credentials and fixed recipient; ticket content is plain text', async () => {
  let options, mail;
  await createSupportTicketNotifier(env, o => { options = o; return { sendMail: async m => { mail = m; } }; })({ ...ticket, subject: 'Hello\r\nBcc: outsider@example.test' });
  assert.equal(options.auth.user, env.SUPPORT_SMTP_USER);
  assert.equal(options.auth.pass, env.SUPPORT_SMTP_PASS);
  assert.equal(options.secure, true);
  assert.equal(mail.to, env.SUPPORT_SMTP_USER);
  assert.equal(mail.replyTo.address, ticket.email);
  assert.equal(mail.html, undefined);
  assert.ok(mail.text.includes(ticket.message));
  assert.ok(!/[\r\n]/.test(mail.subject));
  assert.equal(mail.disableUrlAccess, true);
});
test('disabled configuration does not open SMTP connections', async () => {
  const factory = () => { throw Error('Transport must not be created'); };
  const log = () => assert.fail('Unexpected SMTP attempt');
  await createSupportTicketNotifier({ ...env, SUPPORT_EMAIL_ENABLED: 'false' }, factory, log)(ticket);
});

test('live chat creation and customer followups notify helpdesk; staff replies go to the customer', async () => {
  const mails = [];
  const notify = createSupportTicketNotifier({ ...env, SUPPORT_EMAIL_TO: 'queue@example.test' },
    () => ({ sendMail: async mail => mails.push(mail) }));
  const chat = { ...ticket, channel: 'live_chat' };
  await notify(chat);
  await notify(chat, { id: crypto.randomUUID(), message: 'Customer followup', fromSupport: false });
  await notify(chat, { id: crypto.randomUUID(), message: 'Staff answer', fromSupport: true });
  assert.deepEqual(mails.map(m => m.to), ['queue@example.test', 'queue@example.test', ticket.email]);
  assert.ok(mails[1].text.endsWith('Customer followup'));
  assert.ok(mails[2].text.endsWith('Staff answer'));
  assert.equal(mails[2].from.address, env.SUPPORT_SMTP_USER);
  assert.equal(mails[2].replyTo.address, 'queue@example.test');
  assert.equal(mails[2].subject, mails[0].subject);
});

test('staff email never sends to a malformed or multiple customer address', async () => {
  let calls = 0;
  const notify = createSupportTicketNotifier(env, () => ({ sendMail: async () => calls++ }), () => {});
  for (const email of ['', 'a@example.test,b@example.test', 'a@example.test\r\nBcc:b@example.test']) {
    await notify({ ...ticket, email }, { id: crypto.randomUUID(), message: 'Answer', fromSupport: true });
  }
  assert.equal(calls, 0);
});
test('SMTP failure does not reject a committed ticket or log sensitive values', async () => {
  let logged;
  const notify = createSupportTicketNotifier(env, () => ({ sendMail: async () => { throw Object.assign(new Error('secret and ticket body'), { code: 'EAUTH', responseCode: 535 }); } }), (...args) => { logged = args; });
  await notify(ticket);
  assert.equal(logged[1].code, 'EAUTH');
  assert.ok(!JSON.stringify(logged).includes('secret and ticket body'));
  assert.ok(!JSON.stringify(logged).includes(env.SUPPORT_SMTP_PASS));
});
test('malformed recipient is rejected; request email cannot add email recipients', async () => {
  let calls = 0, mail;
  const factory = () => ({ sendMail: async m => { calls++; mail = m; } });
  await createSupportTicketNotifier({ ...env, SUPPORT_EMAIL_TO: 'a@example.test,b@example.test' }, factory, () => {})(ticket);
  assert.equal(calls, 0);
  await createSupportTicketNotifier(env, factory)({ ...ticket, email: 'guest@example.test\r\nBcc:other@example.test' });
  assert.equal(mail.replyTo, undefined);
  assert.equal(mail.to, env.SUPPORT_SMTP_USER);
});
function serviceFixture({ duplicate = false, rollback = false } = {}) {
  let committed = false, notifications = 0;
  const db = () => {};
  db.transaction = async callback => {
    const connection = table => {
      const builder = { insert: data => {
        if (table === 'ticket_conversation') return Promise.resolve();
        builder.inserted = { ...ticket, ...data }; return builder;
      }, onConflict: () => builder, ignore: () => builder,
      returning: async () => duplicate ? [] : [builder.inserted], where: () => builder, first: async () => ticket };
      return builder;
    };
    connection.fn = { now: () => new Date() };
    const result = await callback(connection);
    if (rollback) throw Error('commit failed');
    committed = true; return result;
  };
  const { SupportLiveService } = load('src/app/services/supportLive.service.ts', {
    '@surefy/database': { __esModule: true, default: db }, './supportEmail.service': { notifyNewSupportTicket: async () => {} },
    '../utils/supportValidation': { supportObject: x => x, supportText: x => x, supportUuid: x => x },
  });
  const service = new SupportLiveService(db, async () => { assert.equal(committed, true); notifications++; });
  service.actor = async () => ({ id: crypto.randomUUID(), company_id: crypto.randomUUID(), name: ticket.name, email: ticket.email });
  return { service, count: () => notifications };
}
test('new ticket notifies only after commit, preserving the existing response', async () => {
  const f = serviceFixture(); const result = await f.service.create({}, ticket, 'ticket');
  assert.equal(result.subject, ticket.subject); assert.equal(f.count(), 1);
});
test('idempotent ticket replay does not notify twice', async () => {
  const f = serviceFixture({ duplicate: true });
  await f.service.create({}, { ...ticket, client_request_id: crypto.randomUUID() }, 'ticket');
  assert.equal(f.count(), 0);
});
test('transaction failure sends no notification', async () => {
  const f = serviceFixture({ rollback: true });
  await assert.rejects(f.service.create({}, ticket, 'ticket'), /commit failed/);
  assert.equal(f.count(), 0);
});

function replyFixture({ duplicate = false, rollback = false, admin = true, owner = false, status = 'open' } = {}) {
  let committed = false;
  const notifications = [];
  const actor = { id: crypto.randomUUID(), company_id: crypto.randomUUID(), role: admin ? 'admin' : 'user', admin };
  const savedTicket = { ...ticket, user_id: owner ? actor.id : crypto.randomUUID(), status };
  const savedMessage = { id: crypto.randomUUID(), message: 'Reply text' };
  const db = () => {};
  db.transaction = async callback => {
    const connection = () => {
      const builder = { where: () => builder, first: async () => duplicate ? savedMessage : undefined,
        insert: data => { builder.row = data; return builder; }, returning: async () => [builder.row], update: async () => 1 };
      return builder;
    };
    connection.fn = { now: () => new Date() };
    const result = await callback(connection);
    if (rollback) throw Error('commit failed');
    committed = true;
    return result;
  };
  const { SupportLiveService } = load('src/app/services/supportLive.service.ts', {
    '@surefy/database': { __esModule: true, default: db }, './supportEmail.service': { notifyNewSupportTicket: async () => {} },
    '@surefy/exceptions/CustomError': { CustomError: Error },
    '../utils/supportValidation': { supportObject: x => x, supportText: x => x, supportUuid: x => x },
  });
  const service = new SupportLiveService(db, async (...args) => { assert.equal(committed, true); notifications.push(args); });
  service.actor = async () => actor;
  service.ticketFor = async () => savedTicket;
  return { service, notifications, savedTicket };
}

test('replies notify after commit using stored ticket and preserve the message response', async () => {
  for (const options of [{ admin: true }, { admin: false, owner: true }, { admin: true, owner: true }]) {
    const f = replyFixture(options);
    const result = await f.service.reply({}, ticket.id, { message: 'Reply text', email: 'ignored@example.test' });
    assert.equal(result.message, 'Reply text');
    assert.equal(result.sender_role, options.admin ? 'admin' : 'user');
    assert.equal(result.ticket, undefined);
    assert.equal(f.notifications.length, 1);
    assert.equal(f.notifications[0][0], f.savedTicket);
    assert.equal(f.notifications[0][1].fromSupport, options.admin && !options.owner);
    assert.equal(f.notifications[0][1].id, result.id);
  }
});

test('replayed, rejected and rolled back replies send no email', async () => {
  const replay = replyFixture({ duplicate: true });
  await replay.service.reply({}, ticket.id, { message: 'Reply text', client_message_id: crypto.randomUUID() });
  assert.equal(replay.notifications.length, 0);
  await assert.rejects(replay.service.reply({}, ticket.id, { message: 'Different', client_message_id: crypto.randomUUID() }));
  for (const options of [{ rollback: true }, { status: 'closed' }, { status: 'resolved' }]) {
    const f = replyFixture(options);
    await assert.rejects(f.service.reply({}, ticket.id, { message: 'Reply text' }));
    assert.equal(f.notifications.length, 0);
  }
});
