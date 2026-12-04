import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Knex } from 'knex';
import db from '@surefy/database';
import HTTP401Error from '@surefy/exceptions/HTTP401Error';
import HTTP403Error from '@surefy/exceptions/HTTP403Error';
import HTTP404Error from '@surefy/exceptions/HTTP404Error';
import * as validate from '../utils/superAdminValidation';
import auth from './auth.service';
import { findSuspendedCompanyAccess } from '@surefy/utils/companySuspensionAccess';

export const superAdminDashboardOrigin = 'https://admin.soft7.in';
const hash = (code: string) => createHash('sha256').update(code).digest('hex');
type RequestInfo = { ip: string; userAgent: string };

export class SuperAdminLoginService {
  constructor(private readonly database: Knex = db, private readonly sessions = auth) {}

  private async administrator(connection: Knex.Transaction, id: string) {
    const actor = await connection('users').where({ id, role: 'superadmin', status: 'active' })
      .whereNull('deleted_at').forShare().first('id');
    if (!actor) throw new HTTP403Error({ message: 'Active superadmin access required' });
  }

  private async target(connection: Knex.Transaction, user: any) {
    if (!user || user.deleted_at) throw new HTTP404Error({ message: 'User not found' });
    if (user.role === 'superadmin' || user.status !== 'active' || !user.company_id) {
      throw new HTTP403Error({ message: 'Select an active, non-superadmin user with a company' });
    }
    const company = await connection('companies').where({ id: user.company_id }).whereNull('deleted_at').forShare().first('status');
    if (!company || (company.status !== 'active' && !await findSuspendedCompanyAccess(connection, user.company_id, user.id))) {
      throw new HTTP403Error({ message: 'The target company is not active' });
    }
  }

  async issue(actorId: string, input: unknown) {
    validate.uuid(actorId, 'actorId');
    const body = validate.object(input);
    validate.allowed(body, ['email', 'reason', 'company_id']);
    const email = validate.email(body.email);
    const reason = body.reason === undefined ? 'Superadmin dashboard access' : validate.text(body.reason, 'reason', 1000);
    const companyId = body.company_id === undefined ? undefined : validate.uuid(body.company_id, 'company_id');
    const code = randomBytes(32).toString('base64url');
    return this.database.transaction(async connection => {
      await this.administrator(connection, actorId);
      const query = connection('users').whereRaw('LOWER(email) = ?', [email]).whereNull('deleted_at');
      if (companyId) query.where({ company_id: companyId });
      const users = await query.forShare().limit(2);
      validate.requireInput(users.length < 2, 'Multiple users match this email; provide company_id');
      const user = users[0];
      await this.target(connection, user);
      const id = randomUUID();
      const expires = new Date(Date.now() + 120000);
      await connection('superadmin_login_grants').insert({
        id, code_hash: hash(code), actor_id: actorId, user_id: user.id,
        company_id: user.company_id, reason, expires_at: expires,
      });
      await connection('superadmin_audit_logs').insert({
        actor_id: actorId, company_id: user.company_id, target_id: user.id,
        action: 'user.impersonation.grant', reason, changes: JSON.stringify({ session_id: id }),
      });
      return { login_url: `${superAdminDashboardOrigin}/auth/superadmin#code=${code}`,
        expires_at: expires.toISOString(), expires_in: 120,
        user: { id: user.id, email: user.email, name: user.name, company_id: user.company_id } };
    });
  }

  async exchange(input: unknown, request: RequestInfo) {
    const body = validate.object(input);
    validate.allowed(body, ['code']);
    validate.requireInput(typeof body.code === 'string' && /^[A-Za-z0-9_-]{43}$/.test(body.code), 'Invalid login code');
    const digest = hash(body.code);
    return this.database.transaction(async connection => {
      // A row lock serializes simultaneous exchanges across API replicas.
      const grant = await connection('superadmin_login_grants').where({ code_hash: digest }).forUpdate().first();
      if (!grant || grant.consumed_at || new Date(grant.expires_at).getTime() <= Date.now()) {
        throw new HTTP401Error({ message: 'Login link is invalid, expired, or already used' });
      }
      await this.administrator(connection, grant.actor_id);
      const user = await connection('users').where({ id: grant.user_id }).forShare().first();
      await this.target(connection, user);
      if (user.company_id !== grant.company_id) throw new HTTP403Error({ message: 'The user account has changed; request a new login link' });
      const result = await this.sessions.createSession(user, request.ip, 'admin.soft7.in', {
        actorId: grant.actor_id, sessionId: grant.id,
      });
      await connection('superadmin_login_grants').where({ id: grant.id }).update({ consumed_at: connection.fn.now() });
      await connection('superadmin_audit_logs').insert({
        actor_id: grant.actor_id, company_id: grant.company_id, target_id: grant.user_id,
        action: 'user.impersonation.login', reason: grant.reason, changes: JSON.stringify({ session_id: grant.id }),
      });
      // Write directly in this transaction: the activity belongs on the target user's profile.
      await connection('activity_logs').insert({
        id: randomUUID(), user_id: grant.user_id, company_id: grant.company_id,
        action: 'LOGIN', entity_type: 'AUTH', status: 'SUCCESS', read: false,
        description: `Superadmin ${grant.actor_id} logged in as this user. Session ${grant.id}. Reason: ${grant.reason}`,
        domain_name: 'admin.soft7.in', ip_address: request.ip, user_agent: request.userAgent.slice(0, 500),
        request_method: 'POST', api_endpoint: '/v1/auth/superadmin/exchange',
      });
      return { ...result, redirect_url: `${superAdminDashboardOrigin}/` };
    });
  }
}

export default new SuperAdminLoginService();
