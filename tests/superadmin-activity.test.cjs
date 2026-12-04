const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const ts = require('typescript');
const fs = require('node:fs');
const vm = require('node:vm');
function load(path, deps) {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(path, 'utf8'), {
    compilerOptions: { module: 1, target: 7, esModuleInterop: true },
  }).outputText, { exports, Date, console, require: id => {
    if (id === 'node:crypto') return require(id);
    if (!(id in deps)) throw Error(id);
    return deps[id];
  } });
  return exports;
}
test('request logger records authenticated reads and failures without URL secrets or bodies', async () => {
  const rows = [];
  const { requestActivity } = load('src/app/middleware/requestActivity.middleware.ts', {
    '@surefy/database': () => ({ insert: async row => rows.push(row) }),
  });
  for (const code of [200, 403, 500]) {
    const req = { originalUrl: '/v1/admin/reset/SECRET?token=SECRET', method: 'GET', headers: { authorization: 'SECRET' },
      socket: {}, body: { password: 'SECRET' }, route: { path: '/reset/:token' }, baseUrl: '/SECRET' };
    const res = new EventEmitter(); res.statusCode = code;
    requestActivity(req, res, () => { req.userId = 'actor'; });
    res.emit('finish');
  }
  await Promise.resolve();
  assert.deepEqual(rows.map(r => r.status), ['SUCCESS', 'WARNING', 'ERROR']);
  assert.equal(rows[0].api_endpoint, '/v1/admin/reset/:token');
  assert.ok(!JSON.stringify(rows).includes('SECRET'));
});
test('unauthenticated responses do not fabricate user activity', () => {
  const { requestActivity } = load('src/app/middleware/requestActivity.middleware.ts', {
    '@surefy/database': () => { throw Error('must not persist'); },
  });
  const res = new EventEmitter();
  requestActivity({ originalUrl: '/v1/auth/login' }, res, () => {});
  res.emit('finish');
});
test('dedicated user and category scope cannot be overridden by query filters', async () => {
  let filters;
  const { activityFeed } = load('src/app/http/controllers/superAdminLogs.controller.ts', {
    '@surefy/utils/Controller': { tryCatchAsync: f => f, successResponse: (...args) => args[3] },
    '../../models/activityLogs.model': { getAllActivities: async (_, __, role, input) => { assert.equal(role, 'superadmin'); filters = input; return {}; } },
    '../../models/superAdmin.model': { user: async id => assert.equal(id, 'path-user') },
    '../../utils/superAdminValidation': { uuid: id => id },
    '../../utils/activityFilters': {}, '@surefy/database': {},
    '../../utils/logFilterOptions': load('src/app/utils/logFilterOptions.ts', {}),
  });
  await activityFeed('CONTACT')({ userId: 'superadmin', params: { userId: 'path-user' }, query: { user_id: 'other', type: 'CAMPAIGN' } }, { setHeader() {} });
  assert.equal(filters.user_id, 'path-user');
  assert.equal(filters.type, 'CONTACT');
});

test('dropdown labels normalize without modifying free-text search', () => {
  const { normalizeLogQuery } = load('src/app/utils/logFilterOptions.ts', {});
  const q = normalizeLogQuery({ type: 'Subscribe', action: 'All Actions', user_id: 'All Users',
    time_frame: 'Last 7 Days', search: 'All Users' });
  assert.equal(q.type, 'SUBSCRIPTION');
  assert.equal(q.time_frame, '7days');
  assert.equal(q.action, undefined);
  assert.equal(q.user_id, undefined);
  assert.equal(q.search, 'All Users');
});
