import { Request, Response, NextFunction } from 'express';
import HTTP401Error from '../exceptions/HTTP401Error';
import jwt from 'jsonwebtoken';
import db from '../database';
import { findSuspendedCompanyAccess } from '../utils/companySuspensionAccess';
import { facebookReviewPurpose, facebookReviewSecret } from '../utils/facebookReviewSession';

export interface JWTAuthRequest extends Request {
  userId?: string;
  userRole?: string;
  companyId?: string;
  email?: string;
  phone?: string;
  assigned_plan?:string
  apiRequestId?: string;
  /** For team members: the inviter's userId whose data they should see.
   *  For account owners: same as userId. */
  ownerId?: string;
  facebookReviewPageId?: string;
  impersonatedBy?: string;
  impersonationSessionId?: string;
}

interface JWTPayload {
  userId: string;
  email?: string;
  phone?: string;
  role: string;
  companyId?: string;
  ownerId?: string;
  assigned_plan?:string
  purpose?: string;
  reviewPageId?: string;
  impersonatedBy?: string;
  impersonationSessionId?: string;
}

/**
 * JWT Authentication middleware
 * Requires Authorization: Bearer <token> header
 */
export const jwtAuthMiddleware = async (req: JWTAuthRequest, res: Response, next: NextFunction) => {
  try {
    const authHeader = req.headers['authorization'];

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new HTTP401Error({ message: 'No token provided. Authorization header required' });
    }

    const token = authHeader.substring(7); // Remove 'Bearer ' prefix

    if (!token) {
      throw new HTTP401Error({ message: 'Invalid token format' });
    }

    // Verify token
    const JWT_SECRET = process.env.JWT_SECRET || '1428736492837465';
    let decoded: JWTPayload;
    let publicReview = false;

    try {
      decoded = jwt.verify(token, JWT_SECRET) as JWTPayload;
    } catch (error) {
      try {
        decoded = jwt.verify(token, facebookReviewSecret(JWT_SECRET)) as JWTPayload;
        if (decoded.purpose !== facebookReviewPurpose) throw error;
        publicReview = true;
      } catch {
        throw new HTTP401Error({ message: 'Invalid or expired token' });
      }
    }
    if (publicReview) {
      const expires = Date.parse(process.env.FACEBOOK_REVIEW_EXPIRES_AT || '');
      const endpoint = req.originalUrl.split('?')[0];
      const permitted = /^\/v1\/admin\/facebook-messenger(?:\/|$)/.test(endpoint);
      const destructive = req.method === 'DELETE' || /\/disconnect\/?$/.test(endpoint);
      if (
        process.env.FACEBOOK_REVIEW_ENABLED !== 'true' ||
        process.env.FACEBOOK_REVIEW_PUBLIC_ENABLED !== 'true' ||
        !Number.isFinite(expires) || expires <= Date.now() ||
        !/^\d{1,80}$/.test(decoded.reviewPageId || '') ||
        decoded.reviewPageId !== process.env.FACEBOOK_REVIEW_PAGE_ID ||
        !permitted || destructive
      ) {
        res.status(403).json({ success: false, message: 'This review session can only use the configured Messenger test Page.' });
        return;
      }
      req.facebookReviewPageId = decoded.reviewPageId;
    }

    // ── Live status check ─────────────────────────────────────────
    // Check DB to ensure the user is still active — this blocks suspended
    // users immediately even if they hold a valid JWT token.
    const user = await db('users')
      .where({ id: decoded.userId })
      .whereNull('deleted_at')
      .select('status', 'role', 'company_id')
      .first();

    if (!user) {
      throw new HTTP401Error({ message: 'User not found' });
    }

    if (user.status !== 'active') {
      throw new HTTP401Error({ message: 'Your account is not active. Please contact your administrator.' });
    }
    if (decoded.purpose === 'superadmin-impersonation') {
      if (typeof decoded.impersonatedBy !== 'string' || typeof decoded.impersonationSessionId !== 'string' ||
          user.role === 'superadmin' || user.role !== decoded.role || user.company_id !== decoded.companyId) {
        throw new HTTP401Error({ message: 'Invalid delegated session' });
      }
      const actor = await db('users').where({ id: decoded.impersonatedBy, role: 'superadmin', status: 'active' })
        .whereNull('deleted_at').first('id');
      if (!actor) throw new HTTP401Error({ message: 'The superadmin session has been revoked' });
      req.impersonatedBy = decoded.impersonatedBy;
      req.impersonationSessionId = decoded.impersonationSessionId;
    }
    if (user.role !== 'superadmin' && user.company_id) {
      const company = await db('companies').where({ id: user.company_id, status: 'active' }).whereNull('deleted_at').first('id')
        || await findSuspendedCompanyAccess(db, user.company_id, decoded.userId);
      if (!company) throw new HTTP401Error({ message: 'Your company is not active. Please contact your administrator.' });
    }

    // Attach user info to request
    req.userId = decoded.userId;
    req.userRole = user.role;
    req.companyId = user.company_id;
    req.email = decoded.email;
    req.phone = decoded.phone;
    // req.assigned_plan = decoded.assigned_plan
    // ownerId = inviter's userId for team members, own userId for account owners
    req.ownerId = decoded.ownerId ?? decoded.userId;

    next();
  } catch (error) {
    next(error);
  }
};

/**
 * Role-based authorization middleware
 * Usage: requireRole('admin', 'superadmin')
 */
export const requireRole = (...allowedRoles: string[]) => {
  return (req: JWTAuthRequest, res: Response, next: NextFunction) => {
    try {
      if (!req.userRole) {
        throw new HTTP401Error({ message: 'No user role found in request' });
      }

      if (!allowedRoles.includes(req.userRole)) {
        throw new HTTP401Error({
          message: `Access denied. Required role: ${allowedRoles.join(' or ')}`,
        });
      }

      next();
    } catch (error) {
      next(error);
    }
  };
};

/**
 * Optional JWT authentication middleware
 * Validates if token is provided but doesn't fail if missing
 */
export const optionalJWTAuthMiddleware = async (
  req: JWTAuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const authHeader = req.headers['authorization'];

    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.substring(7);

      if (token) {
        const JWT_SECRET = process.env.JWT_SECRET || 'your-secret-key-change-in-production';

        try {
          const decoded = jwt.verify(token, JWT_SECRET) as JWTPayload;

          req.userId = decoded.userId;
          req.userRole = decoded.role;
          req.companyId = decoded.companyId;
          req.email = decoded.email;
          req.phone = decoded.phone;
        } catch (error) {
          // Token is invalid, but we don't fail - just continue without auth
        }
      }
    }

    next();
  } catch (error) {
    next(error);
  }
};
