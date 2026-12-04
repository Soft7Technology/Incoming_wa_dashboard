const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const { loadSource } = require('./helpers/background-database.cjs');
const source = 'library/surefy/src/utils/companySuspensionAccess.ts';

test('exceptions default to denied and malformed/unrelated configuration cannot query the database', async () => {
  const company = crypto.randomUUID(), user = crypto.randomUUID();
  for (const value of ['', '*', user, `${company}:*`, `${company}:${user}:`, `${company}:${user}:extra`, `${crypto.randomUUID()}:${user}`]) {
    const helper = loadSource(source, {}, { process: { env: { SUSPENDED_COMPANY_USER_ACCESS: value } } });
    const database = () => { throw Error('Unexpected database query'); };
    assert.equal(await helper.findSuspendedCompanyAccess(database, company, user), undefined);
    assert.equal(await helper.findSuspendedCompanyLoginBranding(database, company), undefined);
  }
});

test('PostgreSQL: only the configured active user with a current owned assignment can use a suspended company',
  { skip: process.env.SUSPENSION_ACCESS_DATABASE_TEST !== 'true' }, async () => {
    require('dotenv').config({ quiet: true });
    const db = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 1 }, acquireConnectionTimeout: 10000 });
    const schema = 'suspension_test_' + crypto.randomUUID().replaceAll('-', '');
    const rollback = Error('ROLLBACK_SUSPENSION_TEST');
    const company = crypto.randomUUID(), user = crypto.randomUUID(), peer = crypto.randomUUID(), other = crypto.randomUUID();
    const plan = crypto.randomUUID();
    const env = { SUSPENDED_COMPANY_USER_ACCESS: `${company}:${user}`, JWT_SECRET: 'isolated-suspension-access-test' };
    const helper = loadSource(source, {}, { process: { env } });
    class Unauthorized extends Error { constructor({ message }) { super(message); } }
    try {
      await assert.rejects(db.transaction(async trx => {
        await trx.schema.createSchema(schema);
        await trx.raw('SET LOCAL search_path TO ??', [schema]);
        assert.equal((await trx.raw('SELECT current_schema() AS name')).rows[0].name, schema);
        await trx.schema.createTable('companies', t => {
          t.uuid('id').primary(); t.text('status'); t.text('name'); t.text('domain'); t.text('logo'); t.timestamp('deleted_at');
        });
        await trx.schema.createTable('users', t => {
          t.uuid('id').primary(); t.uuid('company_id'); t.uuid('assigned_plan'); t.text('status'); t.text('role'); t.timestamp('deleted_at');
        });
        await trx.schema.createTable('user_plans', t => {
          t.uuid('id').primary(); t.uuid('company_id'); t.uuid('user_id'); t.boolean('active'); t.text('status');
          t.timestamp('start_date'); t.timestamp('end_date');
        });
        await trx('companies').insert({ id: company, status: 'suspended', name: 'Suspended company', domain: 'app.example.test' });
        await trx('users').insert([{ id: user, company_id: company, assigned_plan: plan, status: 'active', role: 'user' },
          { id: peer, company_id: company, assigned_plan: plan, status: 'active', role: 'user' }]);
        await trx('user_plans').insert({ id: plan, company_id: company, user_id: user, active: true, status: 'COMPLETED',
          start_date: new Date(Date.now() - 86400000), end_date: new Date(Date.now() + 86400000) });
        assert.equal((await helper.findSuspendedCompanyAccess(trx, company, user)).id, company);
        assert.equal(await helper.findSuspendedCompanyAccess(trx, company, peer), undefined);
        assert.equal(await helper.findSuspendedCompanyAccess(trx, other, user), undefined);
        const branding = await helper.findSuspendedCompanyLoginBranding(trx, company);
        assert.deepEqual(Object.keys(branding).sort(), ['domain', 'id', 'logo', 'name']);

        // The optional contacts lookup is not part of this isolated schema.
        const sessionDb = table => table === 'contacts'
          ? { whereRaw() { return this; }, whereNull() { return this; }, count() { return this; }, first: async () => ({ count: 0 }) }
          : trx(table);
        sessionDb.fn = trx.fn;
        const sessionHelper = { ...helper, findSuspendedCompanyAccess: (_db, ...args) => helper.findSuspendedCompanyAccess(trx, ...args) };
        // Avoid a failed SQL statement poisoning the enclosing test transaction.
        const authForSession = loadSource('src/app/services/auth.service.ts', {
          '@surefy/database': sessionDb, '@surefy/utils/companySuspensionAccess': sessionHelper,
          '@surefy/exceptions/HTTP401Error': Unauthorized,
          '../models/company.model': { findById: id => trx('companies').where({ id }).first() },
          '../models/user.model': { updateLastLogin: async () => {} },
          '../models/userPlans.model': { getUserPlan: id => trx('user_plans').where({ user_id: id, active: true }).first() },
          '../models/team.model': { findOne: async () => null },
        }, { process: { env } }).default;
        const middleware = loadSource('library/surefy/src/middleware/jwtAuth.middleware.ts', {
          '../database': trx, '../utils/companySuspensionAccess': helper, '../exceptions/HTTP401Error': Unauthorized,
        }, { process: { env } }).jwtAuthMiddleware;
        class BaseModel { constructor() { this.db = trx; } }
        const companyModel = loadSource('src/app/models/company.model.ts', {
          '@surefy/models/base.model': { BaseModel }, '@surefy/utils/companySuspensionAccess': helper,
        }).default;
        const liveUser = () => trx('users').where({ id: user }).first();
        const session = await authForSession.createSession(await liveUser(), '192.0.2.1', 'app.example.test');
        assert.equal(session.company.status, 'suspended');
        assert.equal(session.data.plan_active, true);
        assert.equal(jwt.verify(session.token, env.JWT_SECRET).role, 'user');
        const request = { headers: { authorization: 'Bearer ' + session.token } };
        let error;
        await middleware(request, {}, e => { error = e; });
        assert.equal(error, undefined); assert.equal(request.userRole, 'user');
        assert.ok(await companyModel.canSend(company, user));
        assert.equal(await companyModel.canSend(company, peer), undefined);

        for (const [table, id, patch] of [
          ['users', user, { status: 'suspended' }], ['users', user, { deleted_at: new Date() }],
          ['users', user, { assigned_plan: null }], ['companies', company, { status: 'inactive' }],
          ['companies', company, { deleted_at: new Date() }], ['user_plans', plan, { active: false }],
          ['user_plans', plan, { status: 'CANCELLED' }], ['user_plans', plan, { user_id: peer }],
          ['user_plans', plan, { company_id: other }], ['user_plans', plan, { end_date: new Date(Date.now() - 86400000) }],
          ['user_plans', plan, { start_date: new Date(Date.now() + 3600000) }],
        ]) {
          const before = await trx(table).where({ id }).first();
          await trx(table).where({ id }).update(patch);
          assert.equal(await helper.findSuspendedCompanyAccess(trx, company, user), undefined, JSON.stringify(patch));
          await middleware({ headers: request.headers }, {}, e => { error = e; });
          assert.ok(error, 'Existing JWT must be denied: ' + JSON.stringify(patch));
          assert.equal(await companyModel.canSend(company, user), undefined);
          await assert.rejects(authForSession.createSession(await liveUser(), '192.0.2.1', 'app.example.test'));
          await trx(table).where({ id }).update(Object.fromEntries(Object.keys(patch).map(k => [k, before[k]])));
        }
        env.SUSPENDED_COMPANY_USER_ACCESS = '';
        assert.equal(await helper.findSuspendedCompanyAccess(trx, company, user), undefined);
        await middleware({ headers: request.headers }, {}, e => { error = e; });
        assert.ok(error);
        assert.equal((await trx('companies').where({ id: company }).first()).status, 'suspended');
        throw rollback;
      }), e => e === rollback);
    } finally { await db.destroy(); }
  });
