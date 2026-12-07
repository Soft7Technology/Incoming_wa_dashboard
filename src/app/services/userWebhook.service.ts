import db from '@surefy/database';
import crypto from 'crypto';
import HTTP400Error from '@surefy/exceptions/HTTP400Error';
import HTTP404Error from '@surefy/exceptions/HTTP404Error';
import { webhookUrl } from '../utils/webhookTarget';
export const USER_WEBHOOK_EVENTS = ['message.received', 'message.sent', 'message.delivered', 'message.read', 'message.failed'];
export type WebhookScope = { companyId: string; userId: string };
const visible = ['id', 'user_id', 'company_id', 'url', 'events', 'status', 'max_retries', 'timeout_ms',
  'created_at', 'updated_at', 'last_triggered_at', 'last_success_at', 'last_failure_at'];
function invalid(message: string): never { throw new HTTP400Error({ message }); }
export class UserWebhookService {
  constructor(private readonly database = db) {}
  query(scope: WebhookScope) {
    if (!scope.userId || !scope.companyId) invalid('Authenticated user and company required');
    return this.database('webhooks').where({ company_id: scope.companyId, user_id: scope.userId }).whereNull('deleted_at');
  }
  async owned(scope: WebhookScope, id: string) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) invalid('Invalid webhook ID');
    const row = await this.query(scope).where({ id }).first();
    if (!row) throw new HTTP404Error({ message: 'Webhook not found' });
    return row;
  }
  validate(body: any, partial = false) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) invalid('JSON object required');
    const allowed = ['url', 'events', 'status', 'max_retries', 'timeout_ms'];
    if (Object.keys(body).some(key => !allowed.includes(key))) invalid('Only url, events, status, max_retries and timeout_ms are accepted; user_id comes from your login');
    const result: any = {};
    if (!partial || body.url !== undefined) { try { result.url = webhookUrl(body.url); } catch (e) { invalid((e as Error).message); } }
    if (!partial || body.events !== undefined) {
      if (!Array.isArray(body.events) || !body.events.length || body.events.some((event: unknown) => !USER_WEBHOOK_EVENTS.includes(event as string))) invalid('Select supported webhook events');
      result.events = JSON.stringify([...new Set(body.events)]);
    }
    if (body.status !== undefined) {
      if (!['active', 'inactive'].includes(body.status)) invalid('status must be active or inactive');
      result.status = body.status;
    }
    for (const [key, min, max] of [['max_retries', 0, 5], ['timeout_ms', 1000, 15000]] as const) {
      if (body[key] !== undefined) {
        if (!Number.isInteger(body[key]) || body[key] < min || body[key] > max) invalid(`Invalid ${key}`);
        result[key] = body[key];
      }
    }
    return result;
  }
  list(scope: WebhookScope) { return this.query(scope).select(visible).orderBy('created_at', 'desc'); }
  async create(scope: WebhookScope, body: any) {
    this.query(scope);
    const values = this.validate(body);
    const [row] = await this.database('webhooks').insert({ ...values, company_id: scope.companyId, user_id: scope.userId,
      secret: crypto.randomBytes(32).toString('hex') }).returning([...visible, 'secret']);
    return row;
  }
  async update(scope: WebhookScope, id: string, body: any) {
    await this.owned(scope, id);
    const [row] = await this.query(scope).where({ id }).update({ ...this.validate(body, true), updated_at: new Date() }).returning(visible);
    return row;
  }
  async remove(scope: WebhookScope, id: string) {
    await this.owned(scope, id);
    await this.query(scope).where({ id }).update({ status: 'inactive', deleted_at: new Date() });
  }
  async logs(scope: WebhookScope, id: string, limit: unknown = '50') {
    await this.owned(scope, id);
    if (!/^\d+$/.test(String(limit)) || Number(limit) < 1 || Number(limit) > 100) invalid('limit must be 1-100');
    return this.database('webhook_logs').where({ webhook_id: id, company_id: scope.companyId }).orderBy('created_at', 'desc').limit(Number(limit));
  }
  async retry(scope: WebhookScope, id: string) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) invalid('Invalid log ID');
    const log = await this.database('webhook_logs').where({ id, company_id: scope.companyId }).first();
    if (!log) throw new HTTP404Error({ message: 'Delivery not found' });
    const hook = await this.owned(scope, log.webhook_id);
    if (hook.status !== 'active' || log.status !== 'failed') invalid('Only failed deliveries to an active webhook can be retried');
    await (await import('./webhook.service')).default.retryWebhook(id);
  }
  async attempts(scope: WebhookScope, id: string, filters: any = {}) {
    await this.owned(scope, id);
    const page = Number(filters.page ?? 1), limit = Number(filters.limit ?? 25);
    if (!Number.isInteger(page) || page < 1 || page > 100000 || !Number.isInteger(limit) || limit < 1 || limit > 100) invalid('Invalid page or limit');
    const query = this.attemptQuery(scope, id, filters);
    const [rows, count] = await Promise.all([query.clone().orderBy('created_at', 'desc').orderBy('id').limit(limit).offset((page - 1) * limit), query.clone().count('* as total').first()]);
    return { rows, page, limit, total: Number(count?.total || 0) };
  }
  attemptQuery(scope: WebhookScope, id: string, filters: any) {
    const query = this.database('webhook_http_attempts').where({ webhook_id: id, company_id: scope.companyId, user_id: scope.userId });
    if (filters.event) {
      if (!USER_WEBHOOK_EVENTS.includes(filters.event)) invalid('Invalid event');
      query.where('event_type', filters.event);
    }
    if (filters.status) {
      if (!['started', 'success', 'failed'].includes(filters.status)) invalid('Invalid status');
      query.where('status', filters.status);
    }
    for (const key of ['from', 'to']) {
      if (filters[key]) {
        if (typeof filters[key] !== 'string' || !Number.isFinite(Date.parse(filters[key]))) invalid(`Invalid ${key}`);
        query.where('created_at', key === 'from' ? '>=' : '<', new Date(filters[key]));
      }
    }
    if (filters.from && filters.to && Date.parse(filters.from) >= Date.parse(filters.to)) invalid('from must precede to');
    return query;
  }
  async stats(scope: WebhookScope, id: string, filters: any = {}) {
    await this.owned(scope, id);
    const rows = await this.attemptQuery(scope, id, filters).select('event_type', 'status').count('* as attempts').countDistinct('log_id as events').groupBy('event_type', 'status');
    return { groups: rows.map(row => ({ ...row, attempts: Number(row.attempts), events: Number(row.events) })),
      total_attempts: rows.reduce((sum, row) => sum + Number(row.attempts), 0),
      note: 'Attempts include retries and connection failures; started means completion is unknown. Distinct event counts across status groups may overlap.' };
  }
  async test(scope: WebhookScope, id: string, body: any) {
    const hook=await this.owned(scope,id);
    if (hook.status !== 'active' || !USER_WEBHOOK_EVENTS.includes(body?.event) || Object.keys(body).some(key=>key!=='event')) invalid('Provide one supported event for an active webhook');
    // Persisted delivery logs provide a shared rate limit across replicas.
    const recent=await this.database('webhook_logs').where({webhook_id:id}).where('created_at','>',new Date(Date.now()-60000)).whereRaw("payload->>'test' = 'true'").count('* as total').first();
    if(Number(recent?.total || 0)>=10) invalid('Limit 10 test events per minute');
    return (await import('./webhook.service')).default.sendTest(hook,body.event);
  }
  async receipts(scope: WebhookScope, id: string) {
    await this.owned(scope,id);
    return this.database('webhook_receipts').where({webhook_id:id,user_id:scope.userId,company_id:scope.companyId}).orderBy('created_at','desc').limit(100);
  }
}
export default new UserWebhookService();
