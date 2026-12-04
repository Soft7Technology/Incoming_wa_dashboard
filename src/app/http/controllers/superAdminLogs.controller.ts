import { Response } from 'express';
import { JWTAuthRequest } from '@surefy/middleware/jwtAuth.middleware';
import { successResponse, tryCatchAsync } from '@surefy/utils/Controller';
import activities from '../../models/activityLogs.model';
import users from '../../models/superAdmin.model';
import * as validate from '../../utils/superAdminValidation';
import { parseActivityFilters, parseActivityPagination } from '../../utils/activityFilters';
import db from '@surefy/database';
import { normalizeLogQuery, logTypes, auditTypeSql } from '../../utils/logFilterOptions';

export const logOptions = tryCatchAsync(async (req: JWTAuthRequest, res: Response) => successResponse(req, res, 'Log filters', {
  types: logTypes,
  statuses: [
    { value: 'INFO', description: 'Informational events explicitly recorded as INFO.' },
    { value: 'SUCCESS', description: 'Successful operations and API responses below HTTP 400.' },
    { value: 'WARNING', description: 'Warnings and HTTP 4xx API responses.' },
    { value: 'ERROR', description: 'Errors and HTTP 5xx API responses.' },
  ],
  time_frames: ['today', 'yesterday', '7days', '30days', '90days'],
}));

export const activityFeed = (type?: string, summary = false) => tryCatchAsync(async (req: JWTAuthRequest, res: Response) => {
  const filters: Record<string, any> = normalizeLogQuery(req.query);
  if (req.params.userId) {
    const id = validate.uuid(req.params.userId, 'userId');
    await users.user(id);
    filters.user_id = id;
  }
  if (type) filters.type = type;
  res.setHeader('Cache-Control', 'no-store');
  const data = summary ? await activities.summary(req.userId!, filters)
    : await activities.getAllActivities(req.userId!, undefined, 'superadmin', filters);
  return successResponse(req, res, 'User activity history', data);
});

export const auditFeed = tryCatchAsync(async (req: JWTAuthRequest, res: Response) => {
  validate.allowed(req.query, ['actor_id', 'target_id', 'user_id', 'company_id', 'type', 'entity_type', 'status', 'time_frame', 'action', 'search', 'date_from', 'date_to', 'start_date', 'end_date', 'page', 'limit']);
  const input = normalizeLogQuery(req.query);
  const filters = parseActivityFilters(input);
  const { page, limit, offset } = parseActivityPagination(input);
  const query = db('superadmin_audit_logs as a')
    .leftJoin('users as u', 'u.id', 'a.actor_id')
    .leftJoin('users as target_user', 'target_user.id', 'a.target_id');
  const target = req.params.userId || input.target_id || filters.userId;
  if (target) query.where('a.target_id', validate.uuid(target, 'target_id'));
  if (input.actor_id) query.where('a.actor_id', validate.uuid(input.actor_id, 'actor_id'));
  if (filters.type) query.whereRaw(`(${auditTypeSql}) = ?`, [filters.type]);
  if (filters.status && filters.status.toUpperCase() !== 'SUCCESS') query.whereRaw('1 = 0');
  if (filters.timeFrame) {
    const now = new Date(), day = 86400000;
    const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    if (filters.timeFrame === 'today' || filters.timeFrame === 'yesterday') {
      const start = new Date(today.getTime() - (filters.timeFrame === 'yesterday' ? day : 0));
      query.where('a.created_at', '>=', start).where('a.created_at', '<', new Date(start.getTime() + day));
    } else query.where('a.created_at', '>=', new Date(now.getTime() - parseInt(filters.timeFrame, 10) * day)).where('a.created_at', '<=', now);
  }
  if (filters.companyId) query.where('a.company_id', filters.companyId);
  if (filters.action) query.where(builder => builder.whereRaw('LOWER(a.action) = ?', [filters.action!.toLowerCase()])
    .orWhereRaw("LOWER(REGEXP_REPLACE(a.action, '^.*[.]', '')) = ?", [filters.action!.toLowerCase()]));
  if (filters.from) query.where('a.created_at', '>=', filters.from);
  if (filters.to) query.where('a.created_at', '<', filters.to);
  if (filters.search) query.where(builder => {
    const term = `%${filters.search!.replace(/[\\%_]/g, '\\$&')}%`;
    builder.whereILike('a.reason', term).orWhereILike('a.action', term).orWhereILike('u.email', term).orWhereILike('u.name', term).orWhereILike('target_user.email', term).orWhereILike('target_user.name', term);
  });
  const [rows, count] = await Promise.all([
    query.clone().select('a.id', 'a.actor_id', 'a.company_id', 'a.target_id', 'a.action', 'a.reason', 'a.created_at', 'u.name as actor_name', 'u.email as actor_email')
      .select(db.raw(`${auditTypeSql} as entity_type`), 'target_user.name as target_name', 'target_user.email as target_email')
      .orderBy('a.created_at', 'desc').orderBy('a.id', 'desc').limit(limit).offset(offset),
    query.clone().count('a.id as total').first(),
  ]);
  const total = Number(count?.total || 0);
  res.setHeader('Cache-Control', 'no-store');
  return successResponse(req, res, 'Administrative audit history', {
    data: rows.map(row => ({ ...row, status: 'SUCCESS', description: `${row.actor_name || 'Administrator'} performed ${row.action}${row.reason ? `: ${row.reason}` : ''}` })),
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  });
});
