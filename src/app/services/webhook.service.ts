import WebhookModel from '@surefy/console/models/webhook.model';
import WebhookLogModel from '@surefy/console/models/webhookLog.model';
import { CreateWebhookDto, WebhookEvent } from '@surefy/console/interfaces/webhook.interface';
import axios from 'axios';
import * as crypto from 'crypto';
import { webhookUrl, webhookAgent } from '../utils/webhookTarget';
import attempts from './webhookAttempt.service';

class WebhookService {
  async sendTest(webhook: any, eventType: string) {
    const now = new Date().toISOString();
    const payload = {id:crypto.randomUUID(),event:eventType,version:'1',test:true,user_id:webhook.user_id,
      company_id:webhook.company_id,created_at:now,data:{message_id:crypto.randomUUID(),wamid:'test.'+crypto.randomUUID(),
        from:'TEST_SENDER',to:'TEST_RECIPIENT',type:'text',timestamp:now,
        ...(eventType === 'message.received' ? {content:{type:'text',text:'Synthetic webhook verification'}} : {status:eventType.split('.')[1]}),
        ...(eventType === 'message.failed' ? {error:{code:'TEST_ERROR',message:'Synthetic failure status'}} : {})}};
    const log=await WebhookLogModel.create({webhook_id:webhook.id,company_id:webhook.company_id,event_type:eventType,payload,status:'pending',attempt_count:0});
    await this.sendWebhook(webhook,log.id,eventType,payload);
    return {log_id:log.id,event_id:payload.id,test:true};
  }
  /**
   * Create webhook
   */
  async createWebhook(data: CreateWebhookDto) {
    return WebhookModel.create({
      company_id: data.company_id,
      url: data.url,
      secret: data.secret || crypto.randomBytes(32).toString('hex'),
      events: data.events,
      headers: data.headers || {},
      max_retries: data.max_retries || 3,
      timeout_ms: data.timeout_ms || 10000,
    });
  }

  /**
   * Get webhooks for company
   */
  async getWebhooks(companyId: string) {
    return WebhookModel.findByCompanyId(companyId);
  }

  /**
   * Update webhook
   */
  async updateWebhook(id: string, data: any) {
    return WebhookModel.update(id, { ...data, updated_at: new Date() });
  }

  /**
   * Delete webhook
   */
  async deleteWebhook(id: string) {
    return WebhookModel.update(id, { deleted_at: new Date() });
  }

  buildIncomingWebhookPayload(message: any, phoneNumber: any) {
    return {
      whatsapp: {
        messages: [
          {
            callback_type: "incoming_message",
            metaMessageId: message.wamid,
            sid: message.id, // internal message id
            from: message.from_phone,
            to: message.to_phone,
            timestamp: message.created_at ?? new Date().toISOString(),
            profile_name: message.profile_name, // or fetch if available
            content: message.content,
          },
        ],
      },
    }
  }

  /**
   * Trigger webhook for event
   */
  async triggerWebhook(companyId: string, eventType: string, data: any, userId?: string) {
    // Find active webhooks subscribed to this event
    const webhooks = await WebhookModel.findActiveWebhooks(companyId, eventType, userId);

    for (const webhook of webhooks) {
      const payload = webhook.user_id ? { id: crypto.randomUUID(), event: eventType, version: '1',
        user_id: userId, company_id: companyId, created_at: new Date().toISOString(), data } : data;
      // Create webhook log
      const log = await WebhookLogModel.create({
        webhook_id: webhook.id,
        company_id: companyId,
        event_type: eventType,
        payload,
        status: 'pending',
        attempt_count: 0,
      });

      // Send webhook asynchronously
      this.sendWebhook(webhook, log.id, eventType, payload).catch((error) => {
        console.error(`Failed to send webhook ${webhook.id}:`, error);
      });
    }
  }

  /**
   * Send webhook to endpoint
   */
  private async sendWebhook(webhook: any, logId: string, eventType: string, message: any) {
    const payload = message

    // Generate signature if secret exists
    const headers: any = {
      'Content-Type': 'application/json',
      'X-Webhook-Event': eventType,
      ...webhook.headers,
    };
    headers['X-Webhook-Delivery'] = logId;

    if (webhook.secret) {
      const signature = crypto
        .createHmac('sha256', webhook.secret)
        .update(JSON.stringify(payload))
        .digest('hex');
      headers['X-Webhook-Signature'] = signature;
    }

    const startTime = Date.now();
    let attempt = 0;

    while (attempt <= webhook.max_retries) {
      // Persist before dispatch; no unrecorded HTTP call if the database is unavailable.
      const attemptId = await attempts.start(webhook, logId, eventType, payload);
      const attemptStarted = Date.now();
      let response: any;
      try {
        response = await axios.post(webhookUrl(webhook.url), payload, {
          headers,
          httpsAgent: webhookAgent,
          proxy: false,
          maxRedirects: 0,
          maxContentLength: 65536,
          timeout: webhook.timeout_ms,
          validateStatus: () => true, // Don't throw on any status
        });
      } catch (error: any) {
        await attempts.finish(attemptId, attemptStarted, undefined, error.message);
        if (attempt >= webhook.max_retries) {
          await WebhookLogModel.updateAttempt(logId, 'failed', { duration: Date.now() - startTime, error: error.message });
          await WebhookModel.updateLastTriggered(webhook.id, false);
          return;
        }
        attempt++;
        await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
        continue;
      }
      // Logging failures must not cause a duplicate HTTP request after a successful send.
      await attempts.finish(attemptId, attemptStarted, response);
      try {

        const duration = Date.now() - startTime;

        if (response.status >= 200 && response.status < 300) {
          // Success
          await WebhookLogModel.updateAttempt(logId, 'success', {
            statusCode: response.status,
            body: JSON.stringify(response.data).substring(0, 1000),
            duration,
          });

          await WebhookModel.updateLastTriggered(webhook.id, true);
          return;
        } else {
          // Failed but got response
          if (attempt >= webhook.max_retries) {
            await WebhookLogModel.updateAttempt(logId, 'failed', {
              statusCode: response.status,
              body: JSON.stringify(response.data).substring(0, 1000),
              duration,
              error: `HTTP ${response.status}: ${response.statusText}`,
            });

            await WebhookModel.updateLastTriggered(webhook.id, false);
            return;
          }

          // Retry
          attempt++;
          await new Promise((resolve) => setTimeout(resolve, 1000 * attempt)); // Exponential backoff
        }
      } catch (error: any) {
        throw error;
      }
    }
  }

  /**
   * Get webhook logs
   */
  async getWebhookLogs(webhookId: string, limit: number = 100) {
    return WebhookLogModel.findByWebhookId(webhookId, limit);
  }

  /**
   * Retry failed webhook
   */
  async retryWebhook(logId: string) {
    const log = await WebhookLogModel.findById(logId);
    if (!log) {
      throw new Error('Webhook log not found');
    }

    const webhook = await WebhookModel.findById(log.webhook_id);
    if (!webhook) {
      throw new Error('Webhook not found');
    }
    if (webhook.deleted_at || webhook.status !== 'active') throw new Error('Webhook is not active');

    await WebhookLogModel.update(logId, { status: 'retry', attempt_count: 0 });
    await this.sendWebhook(webhook, logId, log.event_type, log.payload);
  }
}

export default new WebhookService();
