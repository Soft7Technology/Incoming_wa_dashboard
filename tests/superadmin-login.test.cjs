const { test } = require('node:test');
const assert = require('node:assert/strict');
const assignmentPermissions = require('./helpers/background-database.cjs').loadSource('src/app/services/contactAssignment.service.ts');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
class HttpError extends Error { constructor({ message }) { super(message); } }
function load(file, deps = {}) {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: 1, target: 7, esModuleInterop: true },
  }).outputText, { exports, Buffer, Date, URL, console, process: { env: { JWT_SECRET: 'unit-test-secret' } }, require: id => {
    if (id in deps) return deps[id];
    if (id.includes('/exceptions/')) return HttpError;
    if (['node:crypto', 'jsonwebtoken', 'uuid'].includes(id)) return require(id);
    if (id.endsWith('/companySuspensionAccess')) return { findSuspendedCompanyAccess: async () => null };
    throw Error('Unexpected dependency ' + id);
  }});
  return exports;
}
const validation = load('src/app/utils/superAdminValidation.ts');
const actorId = crypto.randomUUID(), userId = crypto.randomUUID(), companyId = crypto.randomUUID();
function fixture() {
  let state = { users: [
    { id: actorId, role: 'superadmin', status: 'active', deleted_at: null },
    { id: userId, company_id: companyId, name: 'User', email: 'user@example.test', role: 'user', status: 'active', deleted_at: null },
  ], companies: [{ id: companyId, status: 'active', deleted_at: null }], superadmin_login_grants: [], superadmin_audit_logs: [], activity_logs: [] };
  let issued = 0, grantLocks = 0, failAudit = false;
  function db(table) {
    let predicates = [], maximum = Infinity;
    const rows = () => state[table].filter(row => predicates.every(predicate => predicate(row))).slice(0, maximum);
    const q = {
      where: fields => { predicates.push(row => Object.entries(fields).every(([key, value]) => row[key] === value)); return q; },
      whereRaw: (_, args) => { predicates.push(row => (row.email || '').toLowerCase() === args[0]); return q; },
      whereNull: key => { predicates.push(row => row[key] == null); return q; },
      forShare: () => q,
      select: () => q,
      forUpdate: () => { if (table === 'superadmin_login_grants') grantLocks++; return q; },
      limit: n => { maximum = n; return q; },
      first: async () => rows()[0], then: (resolve, reject) => Promise.resolve(rows()).then(resolve, reject),
      insert: async data => { if (failAudit && table === 'activity_logs') throw Error('audit unavailable'); state[table].push(data); },
      update: async data => { rows().forEach(row => Object.assign(row, data)); },
    };
    return q;
  }
  db.fn = { now: () => new Date() };
  let tail = Promise.resolve();
  db.transaction = callback => {
    const run = tail.then(async () => { const before = structuredClone(state); try { return await callback(db); } catch (e) { state = before; throw e; } });
    tail = run.catch(() => {}); return run;
  };
  const sessions = { createSession: async (user, ip, domain, delegation) => {
    issued++; assert.equal(user.id, userId); assert.equal(domain, 'admin.soft7.in'); assert.equal(delegation.actorId, actorId);
    return { token: 'test-session', data: { id: user.id }, expiresIn: '15m' };
  } };
  const { SuperAdminLoginService } = load('src/app/services/superAdminLogin.service.ts', {
    '@surefy/database': { __esModule: true, default: db }, '../utils/superAdminValidation': validation,
    './auth.service': { __esModule: true, default: sessions },
  });
  return { service: new SuperAdminLoginService(db, sessions), db, state: () => state,
    issued: () => issued, locks: () => grantLocks, failAudit: () => { failAudit = true; } };
}
const request = { ip: '127.0.0.1', userAgent: 'unit test' };
const codeFrom = grant => new URLSearchParams(new URL(grant.login_url).hash.slice(1)).get('code');

test('real session issuer preserves target privileges, expires in 15 minutes and excludes credentials', async () => {
  let lastLoginWrites = 0, passwordWrites = 0;
  const db = () => { const q = { where: () => q, whereRaw: () => q, whereNull: () => q, count: () => q, first: async () => ({ count: 0 }) }; return q; };
  const deps = {
    './contactAssignment.service': assignmentPermissions,
    '../models/user.model': { updateLastLogin: async () => lastLoginWrites++, update: async () => passwordWrites++ },
    '../models/company.model': { findById: async () => ({ id: companyId, name: 'Company', status: 'active', api_secret: 'private' }) },
    '../models/userPlans.model': { getUserPlan: async () => null },
    '../models/team.model': { findOne: async () => null },
    '@surefy/database': db, bcrypt: {}, crypto: require('node:crypto'), '../utils': {},
    '../models/passwordReset.model': {}, '../models/companyDomain.model': {},
    '../utils/passwordPolicy': {}, '../models/subscription.model': {}, '../utils/freeTrialPolicy': {},
  };
  const service = load('src/app/services/auth.service.ts', deps).default;
  const result = await service.createSession({ id: userId, company_id: companyId, role: 'user', status: 'active',
    email: 'user@example.test', password: 'private', access_token: 'private' }, '127.0.0.1', 'admin.soft7.in', { actorId, sessionId: crypto.randomUUID() });
  const claims = jwt.verify(result.token, 'unit-test-secret');
  assert.equal(claims.role, 'user');
  assert.equal(claims.impersonatedBy, actorId);
  assert.equal(claims.exp - claims.iat, 900);
  assert.equal(lastLoginWrites, 0);
  assert.equal(result.data.password, undefined);
  assert.equal(result.data.access_token, undefined);
  assert.equal(result.company.api_secret, undefined);
  await assert.rejects(service.resetPassword(result.token, 'unused'), /delegated session/);
  assert.equal(passwordWrites, 0);
});
test('only active superadmins can issue links; email is normalized and only a code hash is stored', async () => {
  const f = fixture();
  await assert.rejects(f.service.issue(userId, { email: 'user@example.test' }), /superadmin/);
  const grant = await f.service.issue(actorId, { email: ' USER@example.test ' });
  assert.equal(new URL(grant.login_url).origin, 'https://admin.soft7.in');
  assert.equal(new URL(grant.login_url).search, '');
  const code = codeFrom(grant);
  assert.match(code, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(f.state().superadmin_login_grants[0].code_hash, crypto.createHash('sha256').update(code).digest('hex'));
  assert.ok(!JSON.stringify(f.state()).includes(code));
  assert.equal(grant.expires_in, 120);
  assert.equal(f.issued(), 0);
});
test('body cannot override destination or privileges; unknown/ambiguous email and inactive targets are rejected', async () => {
  for (const field of ['redirect_url', 'role', 'password', 'actor_id']) {
    await assert.rejects(fixture().service.issue(actorId, { email: 'user@example.test', [field]: 'anything' }), /Unsupported/);
  }
  const f = fixture();
  await assert.rejects(f.service.issue(actorId, { email: 'missing@example.test' }), /not found/);
  f.state().users[1].status = 'suspended';
  await assert.rejects(f.service.issue(actorId, { email: 'user@example.test' }), /active/);
  const g = fixture(); g.state().users[1].role = 'superadmin';
  await assert.rejects(g.service.issue(actorId, { email: 'user@example.test' }), /non-superadmin/);
  const h = fixture(); h.state().companies[0].status = 'suspended';
  await assert.rejects(h.service.issue(actorId, { email: 'user@example.test' }), /company/);
  const i = fixture(); i.state().users.push({ ...i.state().users[1], id: crypto.randomUUID() });
  await assert.rejects(i.service.issue(actorId, { email: 'user@example.test' }), /Multiple/);
});
test('exchange is single use and audits actor plus target without storing session token', async () => {
  const f = fixture(); const code = codeFrom(await f.service.issue(actorId, { email: 'user@example.test' }));
  const results = await Promise.allSettled([f.service.exchange({ code }, request), f.service.exchange({ code }, request)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(f.issued(), 1); assert.equal(f.locks(), 2);
  assert.ok(f.state().superadmin_login_grants[0].consumed_at);
  assert.equal(f.state().activity_logs[0].user_id, userId);
  assert.ok(f.state().activity_logs[0].description.includes(actorId));
  assert.equal(f.state().superadmin_audit_logs[1].target_id, userId);
  assert.ok(!JSON.stringify(f.state()).includes('test-session'));
});
test('expired and unknown grants are rejected without creating a session', async () => {
  const f = fixture(); const code = codeFrom(await f.service.issue(actorId, { email: 'user@example.test' }));
  f.state().superadmin_login_grants[0].expires_at = new Date(0);
  await assert.rejects(f.service.exchange({ code }, request), /expired/);
  await assert.rejects(f.service.exchange({ code: crypto.randomBytes(32).toString('base64url') }, request), /invalid/);
  assert.equal(f.issued(), 0);
});
test('actor revocation and account changes are checked again on exchange', async () => {
  for (const mutate of [s => { s.users[0].status = 'suspended'; }, s => { s.users[1].status = 'suspended'; },
    s => { s.users[1].company_id = crypto.randomUUID(); }, s => { s.companies[0].status = 'suspended'; }]) {
    const f = fixture(); const code = codeFrom(await f.service.issue(actorId, { email: 'user@example.test' }));
    mutate(f.state()); await assert.rejects(f.service.exchange({ code }, request)); assert.equal(f.issued(), 0);
  }
});
test('audit failure prevents returning a session and rolls back code consumption', async () => {
  const f = fixture(); const code = codeFrom(await f.service.issue(actorId, { email: 'user@example.test' }));
  f.failAudit(); await assert.rejects(f.service.exchange({ code }, request), /audit unavailable/);
  assert.equal(f.state().superadmin_login_grants[0].consumed_at, undefined);
  assert.equal(f.state().superadmin_audit_logs.length, 1);
});
test('delegated JWT middleware enforces live actor role, target role and company', async () => {
  const f = fixture();
  const { jwtAuthMiddleware } = load('library/surefy/src/middleware/jwtAuth.middleware.ts', {
    '../database': { __esModule: true, default: f.db }, '../utils/facebookReviewSession': {},
  });
  const claims = { userId, companyId, role: 'user', purpose: 'superadmin-impersonation', impersonatedBy: actorId, impersonationSessionId: crypto.randomUUID() };
  const run = async (payload = claims) => {
    const req = { headers: { authorization: 'Bearer ' + jwt.sign(payload, 'unit-test-secret', { expiresIn: '15m' }) } };
    let error; await jwtAuthMiddleware(req, {}, e => { error = e; }); return { req, error };
  };
  assert.equal((await run()).req.impersonatedBy, actorId);
  f.state().users[0].role = 'user'; assert.match((await run()).error.message, /revoked/);
  f.state().users[0].role = 'superadmin'; assert.match((await run({ ...claims, companyId: crypto.randomUUID() })).error.message, /Invalid/);
  assert.match((await run({ ...claims, role: 'admin' })).error.message, /Invalid/);
});
