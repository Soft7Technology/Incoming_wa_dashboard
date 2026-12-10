import db from '@surefy/database';
import HTTP400Error from '@surefy/exceptions/HTTP400Error';
import HTTP403Error from '@surefy/exceptions/HTTP403Error';
import HTTP404Error from '@surefy/exceptions/HTTP404Error';
import { CustomError } from '@surefy/exceptions/CustomError';

export interface QuickReplyContext { userId: string; ownerId: string; companyId: string; email?: string }
const columns = ['id', 'title', 'shortcut', 'message', 'created_at', 'updated_at'];
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export function quickReplyInput(value: unknown, partial = false): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HTTP400Error({ message: 'Quick reply must be an object' });
  }
  const input = value as Record<string, unknown>;
  if (!Object.keys(input).length || Object.keys(input).some(key => !['title', 'shortcut', 'message'].includes(key))) {
    throw new HTTP400Error({ message: 'Provide only title, shortcut and message' });
  }
  const result: Record<string, string> = {};
  for (const [field, max] of [['title', 100], ['shortcut', 32], ['message', 4096]] as const) {
    if (partial && input[field] === undefined) continue;
    if (typeof input[field] !== 'string' || !(input[field] as string).trim()) {
      throw new HTTP400Error({ message: `${field} must be a non-empty string` });
    }
    let text = input[field] as string;
    // Preserve message whitespace/line breaks as authored; normalize identifiers only.
    if (field !== 'message') text = text.trim();
    if (field === 'shortcut') text = text.replace(/^\//, '').toLowerCase();
    if (text.length > max || text.includes('\0')) {
      throw new HTTP400Error({ message: `${field} must be at most ${max} characters and contain no null bytes` });
    }
    if (field === 'shortcut' && !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(text)) {
      throw new HTTP400Error({ message: 'shortcut must start with a letter or digit and contain only letters, digits, underscores or hyphens' });
    }
    result[field] = text;
  }
  return result;
}

export function quickReplyListInput(query: Record<string, unknown>) {
  const number = (value: unknown, fallback: number, max: number, name: string) => {
    if (value === undefined) return fallback;
    if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value) || Number(value) > max) {
      throw new HTTP400Error({ message: `${name} must be an integer between 1 and ${max}` });
    }
    return Number(value);
  };
  if (query.search !== undefined && (typeof query.search !== 'string' || query.search.length > 100 || query.search.includes('\0'))) {
    throw new HTTP400Error({ message: 'search must be a string of at most 100 characters' });
  }
  return { page: number(query.page, 1, 1000000, 'page'), limit: number(query.limit, 20, 100, 'limit'),
    search: typeof query.search === 'string' ? query.search.trim() : '' };
}

export class QuickReplyService {
  constructor(private connection: typeof db = db) {}

  private async authorize(context: QuickReplyContext, write = false) {
    if (!context.userId || !context.ownerId || !context.companyId) {
      throw new HTTP403Error({ message: 'User and company context are required' });
    }
    if (context.userId === context.ownerId) return;
    if (write) throw new HTTP403Error({ message: 'Only the account owner can manage shared quick replies' });
    const member = await this.connection('user_team').where({ company_id: context.companyId,
      invite_sent_by: context.ownerId, invite_status: 'accepted' }).andWhere(query => {
      query.where('user_id', context.userId);
      if (context.email) query.orWhere(legacy => legacy.whereNull('user_id').where('email', context.email!));
    }).first('id');
    if (!member) throw new HTTP403Error({ message: 'You are no longer a member of this account' });
  }

  private scoped(context: QuickReplyContext) {
    return this.connection('inbox_quick_replies').where({ user_id: context.ownerId, company_id: context.companyId })
      .whereNull('deleted_at');
  }

  private validateId(id: string) {
    if (typeof id !== 'string' || !uuid.test(id)) throw new HTTP400Error({ message: 'Quick reply ID must be a UUID' });
  }

  private conflict(error: any): never {
    if (error?.code === '23505' && error?.constraint === 'inbox_quick_replies_active_shortcut_unique') {
      throw new CustomError('This shortcut already exists in your account', 409, true, { code: 'QUICK_REPLY_SHORTCUT_EXISTS' });
    }
    throw error;
  }

  async list(context: QuickReplyContext, query: Record<string, unknown>) {
    await this.authorize(context);
    const { page, limit, search } = quickReplyListInput(query);
    const builder = this.scoped(context);
    if (search) {
      const pattern = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
      builder.andWhere(match => match.whereILike('title', pattern).orWhereILike('shortcut', pattern).orWhereILike('message', pattern));
    }
    const [count, rows] = await Promise.all([
      builder.clone().count('* as total').first(),
      builder.clone().select(columns).orderBy('shortcut', 'asc').orderBy('id', 'asc').limit(limit).offset((page - 1) * limit),
    ]);
    const total = Number(count?.total || 0);
    return { quick_replies: rows, can_manage: context.userId === context.ownerId,
      pagination: { page, limit, total, total_pages: Math.ceil(total / limit) } };
  }

  async get(context: QuickReplyContext, id: string) {
    await this.authorize(context);
    this.validateId(id);
    const row = await this.scoped(context).where({ id }).first(columns);
    if (!row) throw new HTTP404Error({ message: 'Quick reply not found' });
    return row;
  }

  async create(context: QuickReplyContext, body: unknown) {
    await this.authorize(context, true);
    const data = quickReplyInput(body);
    try {
      const [row] = await this.connection('inbox_quick_replies').insert({ ...data, user_id: context.ownerId, company_id: context.companyId }).returning(columns);
      return row;
    } catch (error) { return this.conflict(error); }
  }

  async update(context: QuickReplyContext, id: string, body: unknown) {
    await this.authorize(context, true);
    this.validateId(id);
    const data = quickReplyInput(body, true);
    try {
      const [row] = await this.scoped(context).where({ id }).update({ ...data, updated_at: this.connection.fn.now() }).returning(columns);
      if (!row) throw new HTTP404Error({ message: 'Quick reply not found' });
      return row;
    } catch (error) { return this.conflict(error); }
  }

  async remove(context: QuickReplyContext, id: string) {
    await this.authorize(context, true);
    this.validateId(id);
    const [row] = await this.scoped(context).where({ id }).update({ deleted_at: this.connection.fn.now(), updated_at: this.connection.fn.now() }).returning('id');
    if (!row) throw new HTTP404Error({ message: 'Quick reply not found' });
    return { id: row.id, deleted: true };
  }
}

export default new QuickReplyService();
