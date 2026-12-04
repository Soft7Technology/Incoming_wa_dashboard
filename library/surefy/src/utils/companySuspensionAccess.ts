import { Knex } from 'knex';

type Connection = Knex | Knex.Transaction;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Server-managed exceptions, scoped to both company and user. Never trust a JWT or request flag. */
function exceptions(companyId: string): string[] {
  return (process.env.SUSPENDED_COMPANY_USER_ACCESS || '').split(',').flatMap(entry => {
    const parts = entry.trim().split(':');
    const [company, user] = parts;
    return parts.length === 2 && uuid.test(company || '') && uuid.test(user || '') && company === companyId ? [user] : [];
  });
}

/** An exception requires a live active user and their current, completed plan snapshot. */
export async function findSuspendedCompanyAccess(database: Connection, companyId: string, userId: string) {
  if (!exceptions(companyId).includes(userId)) return undefined;
  return exceptionQuery(database, companyId, [userId]).first('c.id');
}

/** Public login branding only; this must never authorize registration or an unidentified user. */
export async function findSuspendedCompanyLoginBranding(database: Connection, companyId: string) {
  const users = exceptions(companyId);
  if (!users.length) return undefined;
  return exceptionQuery(database, companyId, users).first('c.id', 'c.name', 'c.logo', 'c.domain');
}

function exceptionQuery(database: Connection, companyId: string, users: string[]) {
  return database('companies as c')
    .join('users as u', 'u.company_id', 'c.id')
    .join('user_plans as p', function () {
      this.on('p.id', 'u.assigned_plan').andOn('p.user_id', 'u.id').andOn('p.company_id', 'c.id');
    })
    .where({ 'c.id': companyId, 'c.status': 'suspended', 'u.status': 'active', 'p.active': true, 'p.status': 'COMPLETED' })
    .whereIn('u.id', users)
    .whereNull('c.deleted_at').whereNull('u.deleted_at')
    .where('p.start_date', '<=', database.fn.now()).where('p.end_date', '>', database.fn.now());
}
