import { Response } from 'express';
import { successResponse, tryCatchAsync } from '@surefy/utils/Controller';
import { AuthRequest } from '@surefy/middleware/auth.middleware';
import service, { USER_WEBHOOK_EVENTS } from '../../services/userWebhook.service';
const scope = (req: AuthRequest) => ({ userId: req.userId!, companyId: req.companyId! });
class WebhookController {
  test = tryCatchAsync(async (req: AuthRequest, res: Response) => successResponse(req, res, 'Test completed; inspect attempts for delivery result', await service.test(scope(req), req.params.id, req.body)));
  receipts = tryCatchAsync(async (req: AuthRequest, res: Response) => successResponse(req, res, 'Test receiver records', await service.receipts(scope(req), req.params.id)));
  attempts = tryCatchAsync(async (req: AuthRequest, res: Response) => successResponse(req, res, 'HTTP attempts', await service.attempts(scope(req), req.params.id, req.query)));
  stats = tryCatchAsync(async (req: AuthRequest, res: Response) => successResponse(req, res, 'Webhook request counts', await service.stats(scope(req), req.params.id, req.query)));
  events = tryCatchAsync(async (req: AuthRequest, res: Response) => successResponse(req, res, 'Supported webhook events', USER_WEBHOOK_EVENTS));
  createWebhook = tryCatchAsync(async (req: AuthRequest, res: Response) => successResponse(req, res, 'Webhook registered; save the secret now', await service.create(scope(req), req.body), 201));
  getWebhooks = tryCatchAsync(async (req: AuthRequest, res: Response) => successResponse(req, res, 'User webhooks', await service.list(scope(req))));
  updateWebhook = tryCatchAsync(async (req: AuthRequest, res: Response) => successResponse(req, res, 'Webhook updated', await service.update(scope(req), req.params.id, req.body)));
  deleteWebhook = tryCatchAsync(async (req: AuthRequest, res: Response) => { await service.remove(scope(req), req.params.id); return successResponse(req, res, 'Webhook deleted'); });
  getWebhookLogs = tryCatchAsync(async (req: AuthRequest, res: Response) => successResponse(req, res, 'Webhook deliveries', await service.logs(scope(req), req.params.id, req.query.limit)));
  retryWebhook = tryCatchAsync(async (req: AuthRequest, res: Response) => { await service.retry(scope(req), req.params.logId); return successResponse(req, res, 'Delivery retry completed'); });
}
export default new WebhookController();
