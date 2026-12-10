import { Response } from 'express';
import { JWTAuthRequest } from '@surefy/middleware/jwtAuth.middleware';
import { successResponse, tryCatchAsync } from '@surefy/utils/Controller';
import service from '../../services/quickReply.service';

const context = (req: JWTAuthRequest) => ({ userId: req.userId!, ownerId: (req.ownerId ?? req.userId)!, companyId: req.companyId!, email: req.email });

class QuickReplyController {
  list = tryCatchAsync(async (req: JWTAuthRequest, res: Response) =>
    successResponse(req, res, 'Quick replies retrieved', await service.list(context(req), req.query)));
  get = tryCatchAsync(async (req: JWTAuthRequest, res: Response) =>
    successResponse(req, res, 'Quick reply retrieved', await service.get(context(req), req.params.id)));
  create = tryCatchAsync(async (req: JWTAuthRequest, res: Response) =>
    successResponse(req, res, 'Quick reply created', await service.create(context(req), req.body), 201));
  update = tryCatchAsync(async (req: JWTAuthRequest, res: Response) =>
    successResponse(req, res, 'Quick reply updated', await service.update(context(req), req.params.id, req.body)));
  remove = tryCatchAsync(async (req: JWTAuthRequest, res: Response) =>
    successResponse(req, res, 'Quick reply deleted', await service.remove(context(req), req.params.id)));
}
export default new QuickReplyController();
