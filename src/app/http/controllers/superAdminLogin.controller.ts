import { Request, Response } from 'express';
import { JWTAuthRequest } from '@surefy/middleware/jwtAuth.middleware';
import { successResponse, tryCatchAsync } from '@surefy/utils/Controller';
import HTTP403Error from '@surefy/exceptions/HTTP403Error';
import service, { superAdminDashboardOrigin } from '../../services/superAdminLogin.service';

function privateResponse(res: Response) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

export const issueSuperAdminLogin = tryCatchAsync(async (req: JWTAuthRequest, res: Response) => {
  privateResponse(res);
  return successResponse(req, res, 'Single-use dashboard login link created', await service.issue(req.userId!, req.body));
});

export const exchangeSuperAdminLogin = tryCatchAsync(async (req: Request, res: Response) => {
  privateResponse(res);
  if (req.headers.origin && req.headers.origin !== superAdminDashboardOrigin) {
    throw new HTTP403Error({ message: 'Exchange this login link from the admin dashboard' });
  }
  const result = await service.exchange(req.body, {
    ip: req.ip || req.socket.remoteAddress || '', userAgent: req.headers['user-agent'] || '',
  });
  return successResponse(req, res, 'Superadmin user session created', result);
});
