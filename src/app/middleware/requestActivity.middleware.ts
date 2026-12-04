import { Response, NextFunction } from 'express';
import { JWTAuthRequest } from '@surefy/middleware/jwtAuth.middleware';
import db from '@surefy/database';
import { randomUUID } from 'node:crypto';

// Mount before routers so finish sees the identity established by their authentication.
export function requestActivity(req: JWTAuthRequest, res: Response, next: NextFunction) {
  const started = Date.now();
  const namespace = req.originalUrl.match(/^\/v1\/(admin|super-admin|api|auth)(?:\/|$)/)?.[1] || 'other';
  res.once('finish', () => {
    if (!req.userId) return;
    // Route templates exclude path parameters (which can contain tokens or personal data).
    const route = typeof req.route?.path === 'string' ? req.route.path : '/unmatched';
    const endpoint = `/v1/${namespace}${route}`.slice(0, 500);
    void db('activity_logs').insert({
      id: randomUUID(),
      user_id: req.userId, company_id: req.companyId || null,
      action: req.method, entity_type: 'API_REQUEST', read: false,
      status: res.statusCode >= 500 ? 'ERROR' : res.statusCode >= 400 ? 'WARNING' : 'SUCCESS',
      description: `${req.method} ${route} — HTTP ${res.statusCode}, ${Date.now() - started}ms${req.impersonatedBy ? `; superadmin ${req.impersonatedBy} acting as user` : ''}`,
      request_method: req.method, api_endpoint: endpoint,
      ip_address: req.ip || req.socket.remoteAddress || '',
      user_agent: (req.headers['user-agent'] || '').slice(0, 500),
    }).catch(() => console.error('Failed to persist API request activity'));
  });
  next();
}
