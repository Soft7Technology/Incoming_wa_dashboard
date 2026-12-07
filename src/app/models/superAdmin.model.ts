import { BaseModel } from '@surefy/models/base.model';
import { Knex } from 'knex';
import { CompanyFields, SuperAdminFilters, CompanyCollection, CreditInput, CompanyOverviewStats } from '../interfaces/superAdmin.interface';
import HTTP404Error from '@surefy/exceptions/HTTP404Error';
import HTTP400Error from '@surefy/exceptions/HTTP400Error';
import subscriptionModel from './subscription.model';
import { companyWallet } from '../utils/creditLedger';
import { companyReadScope } from '../utils/platformOrganization';

const companyColumns = [
  'id',
  'name',
  'email',
  'phone',
  'business_id',
  'status',
  'credit_balance',
  'created_at',
  'updated_at',
  'deleted_at',
];
const userColumns = [
  'id',
  'company_id',
  'name',
  'email',
  'phone',
  'role',
  'status',
  'last_login_at',
  'assigned_plan',
  'created_at',
  'updated_at',
];
const domainColumns = [
  'id',
  'company_id',
  'domain_name',
  'hostname',
  'domain_type',
  'status',
  'ssl_status',
  'created_at',
];

class SuperAdminModel extends BaseModel {
  constructor() {
    super('companies');
  }

  async activeAdministrator(id: string) {
    return this.db('users').where({ id, role: 'superadmin', status: 'active' }).whereNull('deleted_at').first('id');
  }

  private applyFilters(
    query: Knex.QueryBuilder,
    f: SuperAdminFilters,
    searchColumns: string[],
    companyColumn?: string,
  ) {
    if (f.search)
      query.where((builder) => {
        const pattern = `%${f.search!.replace(/[\\%_]/g, '\\$&')}%`;
        searchColumns.forEach((column) => builder.orWhereILike(column, pattern));
      });
    if (f.status) query.where('status', f.status);
    if (f.company_id && companyColumn) query.where(companyColumn, f.company_id);
    if (f.from) query.where('created_at', '>=', f.from);
    if (f.to) query.where('created_at', '<', f.to);
    return query;
  }

  private async page(query: Knex.QueryBuilder, columns: string[], f: SuperAdminFilters) {
    const [count, items] = await Promise.all([
      query.clone().count('* as total').first(),
      query
        .clone()
        .select(columns)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(f.limit)
        .offset((f.page - 1) * f.limit),
    ]);
    return { items, pagination: { page: f.page, limit: f.limit, total: Number(count?.total || 0) } };
  }

  companies(f: SuperAdminFilters) {
    const query = this.applyFilters(this.query().whereNull('deleted_at'), f, ['name', 'email', 'phone'], 'id');
    if (f.domain_status)
      query.whereExists(
        this.db('company_domains')
          .select(this.db.raw('1'))
          .whereRaw('company_domains.company_id = companies.id')
          .where('status', f.domain_status),
      );
    return this.page(query, companyColumns, f);
  }

  async company(id: string, trx: Knex | Knex.Transaction = this.db, lock = false) {
    const query = trx('companies').where({ id }).whereNull('deleted_at');
    if (lock) query.forUpdate();
    const row = await query.first(companyColumns);
    if (!row) throw new HTTP404Error({ message: 'Company not found' });
    return row;
  }

  async overview() {
    const [companies, users, domains] = await Promise.all([
      this.query()
        .whereNull('deleted_at')
        .select('status')
        .count('* as count')
        .sum('credit_balance as credit_balance')
        .groupBy('status'),
      this.db('users').whereNull('deleted_at').select('status').count('* as count').groupBy('status'),
      this.db('company_domains').select('status').count('* as count').groupBy('status'),
    ]);
    return { companies, users, domains };
  }

  async companyOverview(id: string) {
    const company = await this.company(id);
    return { company, stats: await this.messagingStats({ company_id: id }) };
  }

  private async messagingStats(scope: { company_id: string; user_id?: string }): Promise<CompanyOverviewStats> {
    const templateQuery = this.db('templates').where({ company_id: scope.company_id }).whereNull('deleted_at');
    // Templates belong to a user's WABA accounts; templates has no user_id column.
    if (scope.user_id) templateQuery.whereIn('waba_id', this.db('waba_accounts')
      .select('id').where(scope).whereNull('deleted_at'));
    const [messages, templates] = await Promise.all([
      this.db('messages')
        .where(scope)
        .whereNot('status', 'deleted')
        .select(this.db.raw(`
          COUNT(*) AS total_message,
          COUNT(*) FILTER (WHERE direction = 'outbound' AND status IN ('delivered', 'read')) AS delivered_messages,
          COUNT(*) FILTER (WHERE direction = 'outbound' AND status = 'failed') AS failed_messages,
          COUNT(*) FILTER (WHERE direction = 'inbound') AS received_messages,
          COUNT(*) FILTER (WHERE direction = 'outbound' AND type = 'template') AS message_templates
        `))
        .first(),
      templateQuery.count('* as total').first(),
    ]);
    const stats: CompanyOverviewStats = {
      total_message: Number(messages?.total_message || 0),
      delivered_messages: Number(messages?.delivered_messages || 0),
      failed_messages: Number(messages?.failed_messages || 0),
      received_messages: Number(messages?.received_messages || 0),
      templates: Number(templates?.total || 0),
      message_templates: Number(messages?.message_templates || 0),
    };
    return stats;
  }

  async userOverview(companyId: string, userId: string) {
    const user = await this.user(userId, companyId);
    return { user, stats: await this.messagingStats({ company_id: companyId, user_id: userId }) };
  }

  async userActivePlan(companyId: string, userId: string) {
    await this.user(userId, companyId);
    const now = new Date();
    const plan = await this.db('user_plans')
      .where({ company_id: companyId, user_id: userId, active: true, status: 'COMPLETED' })
      .where('start_date', '<=', now)
      .where('end_date', '>', now)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .first('id', 'user_id', 'company_id', 'plan_name', 'price',
        'billing_cycle', 'status', 'active', 'start_date', 'end_date', 'duration_days', 'limits', 'usage', 'created_at');
    return { active_plan: plan ?? null };
  }

  async details(id: string) {
    const company = await this.company(id);
    const [users, domains, campaigns, contacts] = await Promise.all([
      this.db('users').where({ company_id: id }).whereNull('deleted_at').count('* as total').first(),
      this.db('company_domains').where({ company_id: id }).select(domainColumns),
      this.db('campaigns')
        .where({ company_id: id })
        .whereNull('deleted_at')
        .select('status')
        .count('* as count')
        .groupBy('status'),
      this.db('contacts').where({ company_id: id }).whereNull('deleted_at').count('* as total').first(),
    ]);
    return {
      company,
      domains,
      counts: { users: Number(users?.total || 0), contacts: Number(contacts?.total || 0) },
      campaigns,
    };
  }

  async user(id: string, companyId?: string) {
    if (companyId) await this.company(companyId);
    const query = this.db('users').where({ id }).whereNull('deleted_at');
    if (companyId) query.where({ company_id: companyId });
    let user = await query.first(userColumns);
    if (!user && companyId) {
      const platformUser = await this.db('users').where({ id, role: 'superadmin' }).whereNull('deleted_at').first(userColumns);
      if (platformUser && (await companyReadScope(this.db, platformUser)).includes(companyId)) user = platformUser;
    }
    if (!user) throw new HTTP404Error({ message: 'User not found' });
    return user;
  }

  async userDetails(id: string, companyId?: string) {
    const user = await this.user(id, companyId);
    const scope = { user_id: user.id };
    const companies = companyId ? [companyId] : user.role === 'superadmin'
      ? await companyReadScope(this.db, user) : [user.company_id];
    const applyScope = (query: Knex.QueryBuilder) => companies.length === 1
      ? query.where({ ...scope, company_id: companies[0] }) : query.where(scope).whereIn('company_id', companies);
    const [campaigns, contacts, plan] = await Promise.all([
      applyScope(this.db('campaigns')).whereNull('deleted_at')
        .select('status').count('* as count').groupBy('status'),
      applyScope(this.db('contacts')).whereNull('deleted_at').count('* as count').first(),
      user.assigned_plan ? applyScope(this.db('user_plans').where({ id: user.assigned_plan }))
        .first('id', 'user_id', 'company_id', 'plan_name', 'price',
          'billing_cycle', 'status', 'active', 'start_date', 'end_date', 'duration_days', 'limits', 'usage') : null,
    ]);
    return {
      user: { ...user, plan_details: plan ?? null },
      stats: {
        contacts_count: Number(contacts?.count || 0),
        campaigns_count: campaigns.reduce((total: number, row: any) => total + Number(row.count), 0),
        campaigns_by_status: campaigns.map((row: any) => ({ status: row.status, count: Number(row.count) })),
      },
    };
  }

  async collection(resource: CompanyCollection, f: SuperAdminFilters) {
    const definitions = {
      users: { table: 'users', columns: userColumns, search: ['name', 'email', 'phone'], soft: true },
      domains: { table: 'company_domains', columns: domainColumns, search: ['domain_name', 'hostname'], soft: false },
      messages: {
        table: 'messages',
        columns: [
          'id', 'company_id', 'user_id', 'phone_number_id', 'wamid', 'direction', 'type',
          'from_phone', 'to_phone', 'status', 'error_message', 'error_code', 'content', 'context',
          'template_id', 'campaign_id', 'cost', 'queued_at', 'sent_at', 'delivered_at',
          'read_at', 'failed_at', 'created_at', 'updated_at',
        ],
        search: ['from_phone', 'to_phone', 'wamid', 'error_message'],
        soft: false,
      },
      campaigns: {
        table: 'campaigns',
        columns: [
          'id', 'company_id', 'user_id', 'phone_number_id', 'template_id', 'name', 'description',
          'status', 'total_recipients', 'sent_count', 'delivered_count', 'read_count', 'failed_count',
          'invalid_numbers_count', 'total_cost', 'failure_reason', 'scheduled_at', 'started_at',
          'completed_at', 'created_at', 'updated_at',
        ],
        search: ['name', 'description'],
        soft: true,
      },
      contacts: {
        table: 'contacts',
        columns: [
          'id', 'company_id', 'user_id', 'phone_number_id', 'name', 'email', 'phone_number',
          'country_code', 'attributes', 'custom_fields', 'is_valid', 'invalid_reason',
          'is_opted_out', 'assigned_to', 'source', 'notes',
          'status', 'message_count', 'failed_count', 'last_contacted_at', 'last_invalid_at',
          'created_at', 'updated_at',
        ],
        search: ['name', 'email', 'phone_number'],
        soft: true,
      },
      activities: {
        table: 'activity_logs',
        columns: [
          'id',
          'company_id',
          'user_id',
          'action',
          'entity_type',
          'entity_id',
          'description',
          'status',
          'created_at',
        ],
        search: ['description', 'action'],
        soft: true,
      },
      credits: {
        table: 'credit_transactions',
        columns: [
          'id',
          'company_id',
          'type',
          'amount',
          'balance_before',
          'balance_after',
          'reference_type',
          'reference_id',
          'description',
          'created_by',
          'created_at',
        ],
        search: ['description'],
        soft: false,
      },
      audit: {
        table: 'superadmin_audit_logs',
        columns: ['id', 'actor_id', 'company_id', 'target_id', 'action', 'reason', 'changes', 'created_at'],
        search: ['action', 'reason'],
        soft: false,
      },
    };
    const d = definitions[resource];
    const query = this.db(d.table);
    if (resource === 'credits') companyWallet(query, this.db);
    if (d.soft) query.whereNull('deleted_at');
    if (resource === 'messages') query.whereNot('status', 'deleted');
    if (f.user_id && resource === 'users') query.where('id', f.user_id);
    if (f.user_id && resource === 'activities') query.where('user_id', f.user_id);
    if (f.user_id && resource === 'audit') query.where('actor_id', f.user_id);
    if (f.user_id && (resource === 'messages' || resource === 'campaigns' || resource === 'contacts')) query.where('user_id', f.user_id);
    const result = await this.page(this.applyFilters(query, f, d.search, 'company_id'), d.columns, f);
    if (resource !== 'users') return result;

    // Fetch assignment snapshots for this page in one query, rather than one query per user.
    // Keep expired/cancelled assignments visible so the dashboard can show their actual status.
    const assignedUsers = result.items.filter((user: { id: string; company_id: string; assigned_plan: string | null }) => user.assigned_plan);
    const plans = assignedUsers.length ? await this.db('user_plans')
      .where(builder => {
        for (const user of assignedUsers) builder.orWhere({
          id: user.assigned_plan, user_id: user.id, company_id: user.company_id,
        });
      })
      .select('id', 'user_id', 'company_id', 'plan_name', 'price',
        'billing_cycle', 'status', 'active', 'start_date', 'end_date', 'duration_days', 'limits', 'usage') : [];
    const byAssignment = new Map(plans.map(plan => [
      `${plan.company_id}:${plan.user_id}:${plan.id}`, plan,
    ]));
    return { ...result, items: result.items.map((user: { id: string; company_id: string; assigned_plan: string | null }) => ({
      ...user,
      plan_details: byAssignment.get(`${user.company_id}:${user.id}:${user.assigned_plan}`) ?? null,
    })) };
  }

  private audit(
    trx: Knex.Transaction,
    actor: string,
    company: string,
    target: string,
    action: string,
    reason: string,
    changes: unknown,
  ) {
    return trx('superadmin_audit_logs').insert({
      actor_id: actor,
      company_id: company,
      target_id: target,
      action,
      reason,
      changes: JSON.stringify(changes),
    });
  }

  async createCompany(actor: string, fields: CompanyFields, admin: Record<string, string>, reason: string, trialDays?: 3 | 7 | 10) {
    return this.db.transaction(async (trx) => {
      const [company] = await trx('companies')
        .insert({ ...fields, status: 'active', credit_balance: '0.00' })
        .returning(companyColumns);
      const [user] = await trx('users')
        .insert({ ...admin, company_id: company.id, role: 'admin', status: 'active' })
        .returning(userColumns);
      const freePlan = await subscriptionModel.createFreePlan(user.id, company.id, trx, trialDays);
      await this.audit(trx, actor, company.id, company.id, 'company.create', reason, {
        name: company.name,
        initial_admin_id: user.id,
      });
      return { company, user: { ...user, assigned_plan: freePlan.user_plan.id }, freePlan };
    });
  }

  async updateCompany(actor: string, id: string, changes: Record<string, unknown>, reason: string, remove = false) {
    return this.db.transaction(async (trx) => {
      const before = await this.company(id, trx, true);
      if (remove || (changes.status && changes.status !== 'active')) {
        const protectedUser = await trx('users')
          .where({ company_id: id, role: 'superadmin' })
          .whereNull('deleted_at')
          .first('id');
        if (protectedUser) throw new HTTP400Error({ message: 'Cannot disable a company containing a superadmin' });
      }
      const [company] = await trx('companies')
        .where({ id })
        .update({
          ...changes,
          ...(remove ? { deleted_at: trx.fn.now(), status: 'inactive' } : {}),
          updated_at: trx.fn.now(),
        })
        .returning(companyColumns);
      if (!remove && changes.status) {
        await trx('users').where({ company_id: id }).whereNull('deleted_at')
          .update({ status: changes.status, updated_at: trx.fn.now() });
      }
      await this.audit(trx, actor, id, id, remove ? 'company.delete' : 'company.update', reason, {
        before: Object.fromEntries(Object.keys(changes).map((key) => [key, before[key]])),
        after: remove ? { deleted: true } : changes,
      });
      return company;
    });
  }

  async updateUser(actor: string, companyId: string, userId: string, changes: Record<string, unknown>, reason: string) {
    return this.db.transaction(async (trx) => {
      await this.company(companyId, trx, true);
      const user = await trx('users')
        .where({ id: userId, company_id: companyId })
        .whereNull('deleted_at')
        .forUpdate()
        .first(userColumns);
      if (!user) throw new HTTP404Error({ message: 'User not found in this company' });
      if (user.role === 'superadmin' || userId === actor)
        throw new HTTP400Error({ message: 'Superadmin accounts cannot be modified through company management' });
      const [updated] = await trx('users')
        .where({ id: userId })
        .update({ ...changes, updated_at: trx.fn.now() })
        .returning(userColumns);
      await this.audit(trx, actor, companyId, userId, 'user.update', reason, {
        before: Object.fromEntries(Object.keys(changes).map((key) => [key, user[key]])),
        after: changes,
      });
      return updated;
    });
  }

  /** Lock balance and persist ledger/audit together; a retried request cannot credit twice. */
  async addCredit(actor: string, companyId: string, input: CreditInput) {
    return this.db.transaction(async (trx) => {
      const company = await this.company(companyId, trx, true);
      const previous = await trx('credit_transactions')
        .where({ company_id: companyId, reference_type: 'superadmin_manual', reference_id: input.request_id })
        .first();
      if (previous) {
        if (
          Number(previous.amount).toFixed(2) !== input.amount ||
          previous.description !== input.reason ||
          previous.created_by !== actor
        ) {
          throw new HTTP400Error({ message: 'request_id already used with different credit details' });
        }
        return { transaction_id: previous.id, balance_after: previous.balance_after, replayed: true };
      }
      const wallet = await trx('users').where({ id: actor, role: 'superadmin', status: 'active' })
        .whereNull('deleted_at').forUpdate().first();
      if (!wallet) throw new HTTP400Error({ message: 'Active superadmin wallet required' });
      const [updated] = await trx('companies')
        .where({ id: companyId })
        .update({ credit_balance: trx.raw('credit_balance + ?::numeric', [input.amount]), updated_at: trx.fn.now() })
        .returning('credit_balance');
      const [entry] = await trx('credit_transactions')
        .insert({
          company_id: companyId,
          company_name: company.name,
          type: 'credit',
          amount: input.amount,
          balance_before: company.credit_balance,
          balance_after: updated.credit_balance,
          reference_type: 'superadmin_manual',
          reference_id: input.request_id,
          description: input.reason,
          created_by: actor,
        })
        .returning('id');
      await this.audit(trx, actor, companyId, entry.id, 'company.credit', input.reason, {
        amount: input.amount,
        request_id: input.request_id,
      });
      return { transaction_id: entry.id, allocation_transaction_id: entry.id, affects_wallet_balance: false,
        platform_balance_after: wallet.credit_balance, balance_after: updated.credit_balance, replayed: false };
    });
  }
}
export default new SuperAdminModel();
