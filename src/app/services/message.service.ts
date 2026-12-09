import { campaignRecipientNumber } from '../utils/campaignPhone';
import { getDatabaseFailure, reportBackgroundError } from '@surefy/utils/databaseErrors';
import contactOptOut from './contactOptOut.service';
import { recordReminderDelivery } from './reminderDelivery.service';
import { buildRecipient, parseWhatsAppPhone, parseImportedPhone } from '../utils/importPhone';
import { resolveCampaignPhone } from '../utils/campaignPhone';
import { normalizeChatbotResponse, sendChatbotResponseBatch } from '../utils/chatbotResponse';
import { buildChatbotMediaMessage } from '../utils/chatbotMessage';
import { getMessageError } from '@surefy/console/app/utils/messageError';
import MessageModel from '@surefy/console/models/message.model';
import PhoneNumberModel from '@surefy/console/models/phoneNumber.model';
import ContactModel from '../models/contact.model';
import CompanyModel from '@surefy/console/models/company.model';
import TemplateModel from '@surefy/console/models/template.model';
import WabaModel from '@surefy/console/models/waba.model';
import {
  SendMessageDto,
  SendBulkMessageDto,
  MarkAsReadDto,
  MessageStatusUpdate,
  BulkSendMessageDto,
} from '@surefy/console/interfaces/message.interface';
import MetaService from '@surefy/console/services/meta.service';
import CreditService from '@surefy/console/services/credit.service';
import WebhookService from '@surefy/console/services/webhook.service';
import HTTP404Error from '@surefy/exceptions/HTTP404Error';
import HTTP400Error from '@surefy/exceptions/HTTP400Error';
import webhookService from '@surefy/console/services/webhook.service';
import { bulkMessageSendQueue } from '../../queues/bulkMessageSend.queue';
import { v4 as uuidv4, validate as uuidValidate } from 'uuid';
import messageModel from '@surefy/console/models/message.model';
import { publishSocketEvent } from './socket-bridge';
import userModel from '../models/user.model';
import { downloadMedia } from '../utils';
import { assertActivePhone } from '../utils/activePhone';
import ApiRequestLogModel from '../models/apiRequestLog.model';

interface SendMessageOptions {
  phoneNumber?: any; templateRecord?: any; allowUnverifiedRecipient?: boolean;
  source?: string; campaignMessageId?: string; apiRequestId?: string; apiRequestBody?: unknown;
}

const supportedIncomingMessageTypes = new Set([
  'text', 'image', 'video', 'document', 'audio', 'template',
  'interactive', 'location', 'contacts', 'sticker', 'reaction',
]);

class MessageService {
  /**
   * Calculate message cost (simplified pricing)
   */
  private calculateMessageCost(type: string, category?: string): number {
    // Simplified pricing - adjust based on actual Meta pricing
    if (type === 'template') {
      if (category === 'MARKETING') return 0.99;
      if (category === 'UTILITY') return 0.14;
      if (category === 'AUTHENTICATION') return 0.14;
    }
    return 0.145; // Default for text messages
  }

  async getUserStats(userId: any, time_frame: any) {
    const userStats = await userModel.getUserStats(userId, time_frame);
    return userStats;
  }

  /**
   * Send messages
   */
  async sendMessage(data: SendMessageDto, resolved?: SendMessageOptions) {
    if (!resolved?.apiRequestId) return this.sendMessageInternal(data, resolved);
    const id = data.messageUUID || uuidv4();
    const requestId = resolved.apiRequestId;
    await ApiRequestLogModel.startMessage(requestId, id, resolved.apiRequestBody ?? data);
    try {
      return await this.sendMessageInternal({ ...data, messageUUID: id }, resolved);
    } catch (error: any) {
      await ApiRequestLogModel.failMessage(requestId, id,
        getDatabaseFailure(error) ? 'Message outcome could not be recorded' : error?.message || 'Message send failed', !!getDatabaseFailure(error))
        .catch(() => console.error('Could not finalize API message audit', { requestId, messageId: id }));
      throw error;
    }
  }

  private async sendMessageInternal(data: SendMessageDto, resolved?: SendMessageOptions) {
    if (data.shopify_job_id && (resolved?.source !== 'shopify' || data.messageUUID !== data.shopify_job_id || !uuidValidate(data.shopify_job_id))) {
      throw new HTTP400Error({ message: 'Shopify job linkage is reserved for the Shopify message worker' });
    }
    const phoneNumber = resolved?.phoneNumber || await PhoneNumberModel.findByPhoneNumberId(data.phone_number_id);
    if (!phoneNumber || !data.user_id || !data.company_id || phoneNumber.user_id !== data.user_id || phoneNumber.company_id !== data.company_id) {
      throw new HTTP404Error({ message: 'Phone number not found' });
    }
    assertActivePhone(phoneNumber);


    // Verify company has sufficient credits
    // const company = await CompanyModel.findById(data.company_id);
    // if (!company) {
    //   throw new HTTP404Error({ message: 'Company not found' });
    // }

    // const messageCost = this.calculateMessageCost(data.type);
    // if (company.credit_balance < messageCost) {
    //   throw new HTTP400Error({ message: 'Insufficient credits' });
    // }

    try {
      if (resolved?.allowUnverifiedRecipient) {
        data = { ...data, to: campaignRecipientNumber(data.to, data.country_code) };
      } else {
      const candidates = await ContactModel.findCampaignPhoneCandidates(data.user_id, data.company_id, [data.to], phoneNumber.id);
      const recipient = data.country_code
        ? parseImportedPhone(data.to, data.country_code, true)
        : resolveCampaignPhone(data.to, candidates.filter((contact: any) => contact.phone_number_id === phoneNumber.id));
      data = { ...data, to: buildRecipient(recipient.phone_number, recipient.country_code) };
      }
    } catch (error: any) { throw new HTTP400Error({ message: `Invalid recipient: ${error.message}` }); }

    // Build Meta API payload
    const metaPayload: any = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: data.to,
      type: data.type,
    };

    if (data.type === 'text' && data.text) {
      metaPayload.text = data.text;
    } else if (data.type === 'template' && data.template) {
      // Format template for Meta API - language must be an object with 'code' property
      metaPayload.template = {
        ...data.template,
        language:
          typeof data.template.language === 'string' ? { code: data.template.language } : data.template.language,
      };
    } else if (data.type === 'image' && data.image) {
      metaPayload.image = data.image;
    } else if (data.type === 'video' && data.video) {
      metaPayload.video = data.video;
    } else if (data.type === 'document' && data.document) {
      metaPayload.document = {
        ...data.document,
        filename: data.document.filename,
      };
    } else if (data.type === 'audio' && data.audio) {
      metaPayload.audio = data.audio;
    } else if (data.type === 'interactive' && data.interactive) {
      metaPayload.interactive = data.interactive;
    } else if (data.type === 'location' && data.location) {
      metaPayload.location = data.location;
    } else if (data.type === 'contacts' && data.contacts) {
      metaPayload.contacts = data.contacts;
    } else if (data.type === 'sticker' && data.sticker) {
      metaPayload.sticker = data.sticker;
    } else if (data.type === 'reaction' && data.reaction) {
      metaPayload.reaction = data.reaction;
    }

    if (data.context) {
      metaPayload.context = data.context;
    }

    // const messageId = data?.messageUUID && uuidValidate(data.messageUUID) ? data.messageUUID : uuidv4();

    let templateRecordId: string | null = null;
    // Resolve template language at the wider scope so it's available for Meta API fallback
    const templateLanguage =
      data.type === 'template' && data.template
        ? typeof data.template.language === 'string'
          ? data.template.language
          : (data.template.language as any)?.code
        : undefined;

    // Store template definition components (BODY/HEADER/FOOTER with text) for frontend display
    let templateDefinitionComponents: any[] | null = null;

    if (data.type === 'template' && data.template?.name && templateLanguage) {
      const template = resolved?.templateRecord || await TemplateModel.findByNameAndLanguage(data.company_id || data.user_id, data.template.name, templateLanguage, phoneNumber.waba_id);
      if (template) {
        templateRecordId = template.id;
        // Save template definition components for display (BODY, HEADER, FOOTER with text)
        if (Array.isArray(template.components) && template.components.length > 0) {
          templateDefinitionComponents = template.components;
        }
      }
    }

    // If template not found in DB, try to fetch from Meta API using the phone number
    if (data.type === 'template' && data.template?.name && templateLanguage && !templateDefinitionComponents && !resolved?.templateRecord) {
      try {
        // Get phone number details to access waba_id for Meta API call
        const pn = await PhoneNumberModel.findByPhoneNumberId(data.phone_number_id);
        if (pn) {
          const waba = await WabaModel.findById(pn.waba_id);
          if (waba) {
            // Fetch all templates from Meta API and find the one we need
            const metaTemplates = await MetaService.getTemplates(waba.waba_id);
            const matchedTemplate = metaTemplates.data?.find(
              (t: any) => t.name === data.template?.name && t.language === templateLanguage,
            );
            if (matchedTemplate && Array.isArray(matchedTemplate.components) && matchedTemplate.components.length > 0) {
              templateDefinitionComponents = matchedTemplate.components;
            }
          }
        }
      } catch (error) {
        console.warn('Failed to fetch template from Meta API:', error);
      }
    }

    // Build the content to store in DB — include template definition components for frontend display
    // The metaPayload keeps the parameter components for the Meta API call
    const contentToStore = { ...metaPayload };
    if (data.type === 'template' && contentToStore.template && templateDefinitionComponents) {
      // Merge parameters from sent payload into definition components
      const mergedComponents = templateDefinitionComponents.map((defComp: any) => {
        const type = String(defComp.type || '').toLowerCase();
        let paramComp;

        if (type === 'buttons' || type === 'button') {
          const buttonParams = metaPayload.template.components?.filter(
            (pc: any) => String(pc.type || '').toLowerCase() === 'button',
          );
          if (buttonParams && buttonParams.length > 0) {
            const mergedButtons = defComp.buttons?.map((btn: any, btnIdx: number) => {
              const matchingParam = buttonParams.find((bp: any) => bp.index === btnIdx.toString());
              return {
                ...btn,
                parameters: matchingParam?.parameters || [],
              };
            });
            return {
              ...defComp,
              buttons: mergedButtons,
            };
          }
        } else {
          paramComp = metaPayload.template.components?.find((pc: any) => String(pc.type || '').toLowerCase() === type);
        }

        return {
          ...defComp,
          parameters: paramComp?.parameters || [],
        };
      });

      // Store definition components alongside the template data for frontend rendering
      contentToStore.template = {
        ...contentToStore.template,
        components: mergedComponents,
      };
    }

    if ((data.campaign_id || data.shopify_job_id || resolved?.source === 'automation') && await contactOptOut.isBlocked(phoneNumber, metaPayload.to)) {
      const error: any = new Error('Contact opted out of campaign messages');
      error.code = 'CONTACT_OPTED_OUT';
      throw error;
    }

    const message = await MessageModel.createOutbound({
      id: data.messageUUID,
      user_id: data.user_id,
      company_id: data.company_id,
      campaign_id: data.campaign_id,
      phone_number_id: phoneNumber.id,
      profile_name: data.profile_name || '',
      direction: 'outbound',
      type: data.type,
      from_phone: phoneNumber.display_phone_number,
      to_phone: data.to,
      status: 'queued',
      content: contentToStore,
      template_id: templateRecordId,
      ...(data.shopify_job_id ? { shopify_job_id: data.shopify_job_id } : {}),
      // cost: messageCost,
      queued_at: new Date(),
    });

    try {
      // Send via Meta API
      if (!await CompanyModel.canSend(phoneNumber.company_id, phoneNumber.user_id)) {
        throw new HTTP400Error({ message: 'Sending account or company is inactive, suspended or deleted' });
      }
      // Correlate duplicate reports with the exact process and outbound record.
      if (data.campaign_id) {
        console.info('[Campaign Send] Calling Meta once', {
          campaignId: data.campaign_id,
          messageId: message.id,
          source: resolved?.source || 'message-service',
          campaignMessageId: resolved?.campaignMessageId,
          processId: process.pid,
          workerMode: process.env.WORKER_MODE === 'true',
        });
      }
      const metaResponse = await MetaService.sendMessage(phoneNumber.phone_number_id, metaPayload, resolved?.allowUnverifiedRecipient, Boolean(data.shopify_job_id));

      // Update message with WAMID
      await MessageModel.update(message.id, {
        wamid: metaResponse.messages[0].id,
        status: 'sent',
        sent_at: new Date(),
      });

      // Deduct credits
      // await CreditService.deductCredit({
      //   company_id: data.company_id,
      //   amount: messageCost,
      //   reference_type: 'message',
      //   reference_id: message.id,
      //   description: `Message sent to ${data.to}`,
      // });

      // Trigger webhook
      // await WebhookService.triggerWebhook(data.company_id, 'message.sent', {
      //   message_id: message.id,
      //   wamid: metaResponse.messages[0].id,
      //   to: data.to,
      //   timestamp: new Date().toISOString(),
      // });

      return { ...message, wamid: metaResponse.messages[0].id };
    } catch (error: any) {
      // Update message as failed
      if (getDatabaseFailure(error)) throw error;
      await MessageModel.update(message.id, {
        status: 'failed',
        failed_at: new Date(),
        ...getMessageError(error),
      });

      throw error;
    }
  }

  async bulkSendMessage(data: BulkSendMessageDto) {
    const phoneNumber = await PhoneNumberModel.findByPhoneNumberId(data.phone_number_id);
    if (!phoneNumber || !data.user_id || !data.company_id || phoneNumber.user_id !== data.user_id || phoneNumber.company_id !== data.company_id) {
      throw new HTTP404Error({ message: 'Phone number not found' });
    }
    assertActivePhone(phoneNumber);

    // Verify company has sufficient credits
    const user = await userModel.findById(data.user_id);
    if (!user) {
      throw new HTTP404Error({ message: 'User not found' });
    }

    // const messageCost = this.calculateMessageCost(data.type);
    // if (company.credit_balance < messageCost) {
    //   throw new HTTP400Error({ message: 'Insufficient credits' });
    // }

    try {
      const candidates = await ContactModel.findCampaignPhoneCandidates(data.user_id, data.company_id, [data.to], phoneNumber.id);
      const recipient = data.country_code
        ? parseImportedPhone(data.to, data.country_code, true)
        : resolveCampaignPhone(data.to, candidates.filter((contact: any) => contact.phone_number_id === phoneNumber.id));
      data = { ...data, to: buildRecipient(recipient.phone_number, recipient.country_code) };
    } catch (error: any) { throw new HTTP400Error({ message: `Invalid recipient: ${error.message}` }); }

    // Build Meta API payload
    const metaPayload: any = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: data.to,
      type: data.type,
    };

    if (data.type === 'text' && data.text) {
      metaPayload.text = data.text;
    } else if (data.type === 'template' && data.template) {
      // Format template for Meta API - language must be an object with 'code' property
      metaPayload.template = {
        ...data.template,
        language:
          typeof data.template.language === 'string' ? { code: data.template.language } : data.template.language,
      };
    } else if (data.type === 'image' && data.image) {
      metaPayload.image = data.image;
    } else if (data.type === 'video' && data.video) {
      metaPayload.video = data.video;
    } else if (data.type === 'document' && data.document) {
      metaPayload.document = data.document;
    } else if (data.type === 'audio' && data.audio) {
      metaPayload.audio = data.audio;
    } else if (data.type === 'interactive' && data.interactive) {
      metaPayload.interactive = data.interactive;
    } else if (data.type === 'location' && data.location) {
      metaPayload.location = data.location;
    } else if (data.type === 'contacts' && data.contacts) {
      metaPayload.contacts = data.contacts;
    } else if (data.type === 'sticker' && data.sticker) {
      metaPayload.sticker = data.sticker;
    } else if (data.type === 'reaction' && data.reaction) {
      metaPayload.reaction = data.reaction;
    }

    if (data.context) {
      metaPayload.context = data.context;
    }

    // const messageId = data?.messageUUID && uuidValidate(data.messageUUID) ? data.messageUUID : uuidv4();

    let templateRecordId: string | null = null;
    const templateLanguage =
      data.type === 'template' && data.template
        ? typeof data.template.language === 'string'
          ? data.template.language
          : (data.template.language as any)?.code
        : undefined;

    let templateDefinitionComponents: any[] | null = null;

    if (data.type === 'template' && data.template?.name && templateLanguage) {
      const template = await TemplateModel.findByNameAndLanguage(data.company_id || data.user_id, data.template.name, templateLanguage, phoneNumber.waba_id);
      if (template) {
        templateRecordId = template.id;
        if (Array.isArray(template.components) && template.components.length > 0) {
          templateDefinitionComponents = template.components;
        }
      }
    }

    if (data.type === 'template' && data.template?.name && templateLanguage && !templateDefinitionComponents) {
      try {
        const pn = await PhoneNumberModel.findByPhoneNumberId(data.phone_number_id);
        if (pn) {
          const waba = await WabaModel.findById(pn.waba_id);
          if (waba) {
            const metaTemplates = await MetaService.getTemplates(waba.waba_id);
            const matchedTemplate = metaTemplates.data?.find(
              (t: any) => t.name === data.template?.name && t.language === templateLanguage,
            );
            if (matchedTemplate && Array.isArray(matchedTemplate.components) && matchedTemplate.components.length > 0) {
              templateDefinitionComponents = matchedTemplate.components;
            }
          }
        }
      } catch (error) {
        console.warn('Failed to fetch template from Meta API in bulkSendMessage:', error);
      }
    }

    const contentToStore = { ...metaPayload };
    if (data.type === 'template' && contentToStore.template && templateDefinitionComponents) {
      const mergedComponents = templateDefinitionComponents.map((defComp: any) => {
        const type = String(defComp.type || '').toLowerCase();
        let paramComp;

        if (type === 'buttons' || type === 'button') {
          const buttonParams = metaPayload.template.components?.filter(
            (pc: any) => String(pc.type || '').toLowerCase() === 'button',
          );
          if (buttonParams && buttonParams.length > 0) {
            const mergedButtons = defComp.buttons?.map((btn: any, btnIdx: number) => {
              const matchingParam = buttonParams.find((bp: any) => bp.index === btnIdx.toString());
              return {
                ...btn,
                parameters: matchingParam?.parameters || [],
              };
            });
            return {
              ...defComp,
              buttons: mergedButtons,
            };
          }
        } else {
          paramComp = metaPayload.template.components?.find((pc: any) => String(pc.type || '').toLowerCase() === type);
        }

        return {
          ...defComp,
          parameters: paramComp?.parameters || [],
        };
      });

      contentToStore.template = {
        ...contentToStore.template,
        components: mergedComponents,
      };
    }

    // Create message record
    const message = await MessageModel.createOutbound({
      id: data.messageUUID,
      user_id: data.user_id,
      company_id: data.company_id,
      // campaign_id: data.campaign_id,
      phone_number_id: phoneNumber.id,
      direction: 'outbound',
      type: data.type,
      from_phone: phoneNumber.display_phone_number,
      to_phone: data.to,
      status: 'queued',
      content: contentToStore,
      template_id: templateRecordId,
      // cost: messageCost,
      queued_at: new Date(),
    });

    try {
      // Send via Meta API
      if (!await CompanyModel.canSend(phoneNumber.company_id, phoneNumber.user_id)) {
        throw new HTTP400Error({ message: 'Sending account or company is inactive, suspended or deleted' });
      }
      const metaResponse = await MetaService.sendMessage(phoneNumber.phone_number_id, metaPayload);

      // Update message with WAMID
      await MessageModel.update(message.id, {
        wamid: metaResponse.messages[0].id,
        status: 'sent',
        sent_at: new Date(),
      });

      // Deduct credits
      // await CreditService.deductCredit({
      //   company_id: data.company_id,
      //   amount: messageCost,
      //   reference_type: 'message',
      //   reference_id: message.id,
      //   description: `Message sent to ${data.to}`,
      // });

      // Trigger webhook
      // await WebhookService.triggerWebhook(data.company_id, 'message.sent', {
      //   message_id: message.id,
      //   wamid: metaResponse.messages[0].id,
      //   to: data.to,
      //   timestamp: new Date().toISOString(),
      // });

      return { ...message, wamid: metaResponse.messages[0].id };
    } catch (error: any) {
      // Update message as failed
      if (getDatabaseFailure(error)) throw error;
      await MessageModel.update(message.id, {
        status: 'failed',
        failed_at: new Date(),
        ...getMessageError(error),
      });

      throw error;
    }
  }

  /**
   * Mark message as read
   */
  async markAsRead(data: MarkAsReadDto) {
    if (!data.company_id || !data.user_id || typeof data.phone_number_id !== 'string' || !data.phone_number_id.trim()) {
      throw new HTTP400Error({ message: 'Account context and phone number ID are required' });
    }
    if ((data.message_id !== undefined && (typeof data.message_id !== 'string' || !data.message_id.trim())) ||
        (data.contact_id !== undefined && (typeof data.contact_id !== 'string' || !uuidValidate(data.contact_id))) ||
        (!data.message_id && !data.contact_id) || (data.message_id && data.contact_id)) {
      throw new HTTP400Error({ message: 'Provide either message_id (database ID or WhatsApp ID) or a valid contact_id' });
    }
    const phoneNumber = await PhoneNumberModel.findByPhoneNumberId(data.phone_number_id);
    if (!phoneNumber || phoneNumber.user_id !== data.user_id || phoneNumber.company_id !== data.company_id || phoneNumber.deleted_at) {
      throw new HTTP404Error({ message: 'Phone number not found in your account' });
    }

    let contact: any;
    let recipient: string | undefined;
    if (data.contact_id) {
      contact = await ContactModel.findById(data.contact_id);
      if (!contact || contact.user_id !== data.user_id || contact.company_id !== data.company_id ||
          contact.phone_number_id !== phoneNumber.id || contact.deleted_at) {
        throw new HTTP404Error({ message: 'Contact not found in your account' });
      }
      try {
        recipient = buildRecipient(contact.phone_number, contact.country_code);
      } catch {
        throw new HTTP400Error({ message: 'Contact needs a valid international phone number to identify its conversation' });
      }
    }
    const message = await MessageModel.findForInboxRead({
      user_id: data.user_id, company_id: data.company_id, phone_number_id: phoneNumber.id,
    }, { identifier: data.message_id?.trim(), recipient });
    if (!message) throw new HTTP404Error({ message: 'Message not found in this conversation' });

    if (data.actor_id && data.actor_id !== data.user_id) {
      contact = contact || await ContactModel.findOwnedByPhone(data.user_id,
        message.direction === 'inbound' ? message.from_phone : message.to_phone, phoneNumber.id, data.company_id);
      if (!contact || !Array.isArray(contact.assigned_to) || !contact.assigned_to.includes(data.actor_id)) {
        throw new HTTP404Error({ message: 'Conversation is not assigned to you' });
      }
    }

    const updated = await MessageModel.markInboxReadThrough(message);
    let readReceiptSent = false;
    // Viewing an outgoing/failed message never changes its delivery status.
    // A provider failure must not undo the agent's saved inbox read state.
    if (message.direction === 'inbound' && message.wamid) {
      try {
        await MetaService.markAsRead(phoneNumber.phone_number_id, message.wamid);
        readReceiptSent = true;
      } catch {
        console.warn('[Inbox] Read state saved; WhatsApp read receipt failed', { messageId: message.id });
      }
    }
    return { success: true, inbox_read: true, message_id: message.id,
      updated_count: updated.length, read_receipt_sent: readReceiptSent };
  }

  /**
   * Handle message status update from webhook
   */
  async handleStatusUpdate(statusUpdate: MessageStatusUpdate) {
    const timestamp = Number(statusUpdate.timestamp);
    if (!statusUpdate.wamid || !['sent', 'delivered', 'read', 'failed'].includes(statusUpdate.status) ||
        !Number.isFinite(timestamp) || timestamp <= 0 || !Number.isFinite(new Date(timestamp * 1000).getTime())) {
      console.warn('Ignoring invalid Meta message status', { wamid: statusUpdate.wamid, status: statusUpdate.status });
      return null;
    }

    // One indexed UPDATE returns the row; reminder tracking runs independently of that write.
    const [messages] = await Promise.all([
      MessageModel.updateStatus(statusUpdate.wamid, statusUpdate.status, {
        event_at: new Date(timestamp * 1000),
        error_message: statusUpdate.error?.error_data?.details || statusUpdate.error?.message,
        error_code: statusUpdate.error?.code,
      }),
      recordReminderDelivery(statusUpdate),
    ]);
    const message = messages[0];
    if (!message) return null;

    // Trigger webhook
    await WebhookService.triggerWebhook(message.company_id, `message.${statusUpdate.status}`, {
      message_id: message.id,
      wamid: statusUpdate.wamid,
      status: statusUpdate.status,
      timestamp: new Date(statusUpdate.timestamp * 1000).toISOString(),
      error: statusUpdate.error,
      phone_number_id: message.phone_number_id,
      from: message.from_phone,
      to: message.to_phone,
      type: message.type,
    }, message.user_id);
    return message;
  }

  /**
   * Save incoming message
   */
  /**
   * Save incoming WhatsApp message
   */
  async saveIncomingMessage(data: any) {
    try {
      console.log('Saving incoming message', data);

      const phoneNumber = await PhoneNumberModel.findByPhoneNumberId(data.phone_number_id);

      if (!phoneNumber) {
        console.warn(`Phone number not found: ${data.phone_number_id}`);
        return null;
      }

      if (typeof data.message_id !== 'string' || !data.message_id.trim()) {
        throw new HTTP400Error({ message: 'Incoming WhatsApp message ID is required' });
      }
      // Meta retries webhooks. Skip known messages before downloading media again.
      if (await MessageModel.findByWamid(data.message_id)) return null;

      const sender = parseWhatsAppPhone(data.from);
      data = { ...data, from: sender.country_code + sender.phone_number };
      let content = data.content;
      const type = data.type;

      // Handle media messages
      if (['image', 'video', 'audio', 'document'].includes(type)) {
        let mediaId: string | undefined;

        switch (type) {
          case 'image':
            mediaId = content?.image?.id;
            break;

          case 'video':
            mediaId = content?.video?.id;
            break;

          case 'audio':
            mediaId = content?.audio?.id;
            break;

          case 'document':
            mediaId = content?.document?.id;
            break;
        }

        if (mediaId) {
          try {
            const media = await downloadMedia(mediaId);

            content = {
              type,
              media_id: mediaId,
              media_url: media.firebaseUrl,
              mime_type: media.mime_type,
              filename: media.filename,
            };
          } catch (error) {
            console.error(`Failed to download ${type}`, error);

            content = {
              type,
              media_id: mediaId,
            };
          }
        }
      }

      // Handle button replies
      if (type === 'button') {
        content = {
          type: 'button',
          text: content?.button?.text,
          payload: content?.button?.payload,
        };
      }

      // Handle text messages
      if (type === 'text') {
        content = {
          type: 'text',
          text: content?.text?.body || content?.text || '',
        };
      }

      const messagePayload = {
        user_id: phoneNumber.user_id,
        company_id: phoneNumber.company_id,
        profile_name: data.profile_name,

        phone_number_id: phoneNumber.id,
        wamid: data.message_id,

        direction: 'inbound',
        // Preserve unknown payloads, including Meta's errors, as unsupported messages.
        type: type === 'button' ? 'interactive' : supportedIncomingMessageTypes.has(type) ? type : 'unsupported',

        from_phone: data.from,
        to_phone: phoneNumber.display_phone_number,

        status: 'received',

        content,
        context: data.context,

        delivered_at: new Date(),
      };

      const contact = await ContactModel.findOrCreateIncoming({
        user_id: phoneNumber.user_id,
        company_id: phoneNumber.company_id,
        phone_number_id: phoneNumber.id,
        ...sender,
        name: data.profile_name,
      });

      const message = await MessageModel.createIncoming(messagePayload);
      // The unique WAMID constraint also deduplicates deliveries racing across processes.
      if (!message) return null;
      await WebhookService.triggerWebhook(message.company_id, 'message.received', {
        message_id: message.id, wamid: message.wamid, phone_number_id: phoneNumber.id,
        from: message.from_phone, to: message.to_phone, type: message.type,
        timestamp: message.created_at, profile_name: message.profile_name, content: message.content,
      }, phoneNumber.user_id).catch((error) => {
        // A delivery-log failure must not interrupt opt-out handling or the chatbot.
        console.error('[Webhook] Could not record incoming message event', message.id, error.message);
      });
      const preferenceHandled = await contactOptOut.incoming(phoneNumber, contact, data.raw_message || data.content);

      console.log('Incoming message stored', message.id);

      // Emit real-time event so WA_Dashboard browser clients get a toast notification
      const extractedText =
        typeof content === 'object' && content !== null
          ? ((content as any).text ?? (content as any).body ?? (content as any).caption ?? '')
          : typeof content === 'string'
            ? content
            : '';

      await publishSocketEvent('new_message', {
        id: message.id,
        contactId: contact.id,
        userId: String(phoneNumber.user_id),
        companyId: String(phoneNumber.company_id),
        phoneNumberId: String(phoneNumber.id),
        metaPhoneNumberId: String(phoneNumber.phone_number_id),
        wamid: message.wamid,
        inboxRead: false,
        text: extractedText,
        direction: 'incoming',
        sentBy: 'customer',
        status: 'received',
        createdAt: message.created_at ?? new Date().toISOString(),
        mediaType: ['image', 'video', 'audio', 'document'].includes(type) ? type : null,
        contactName: contact.name || data.profile_name || data.from || 'New Contact',
        contactPhone: data.from || '',
        from: data.from || '',
      }).catch(error => console.error('Incoming message socket notification failed', error));

      return { ...message, preference_handled: preferenceHandled };
    } catch (error) {
      reportBackgroundError('Incoming messages', error);
      throw error;
    }
  }

  /**
   * Get messages for company
   */
  async getMessages(companyId: string, userId: string, filters: any = {}) {
    return MessageModel.findByUserId(companyId, userId, filters);
  }

  /**
   * Handle Send ChatBot message
   */
  async sendChatBotMessage(phoneNumberId: string, to: string, response: any, replyToWamid?: string): Promise<any> {
    console.log('Response', JSON.stringify(response));

    if (Array.isArray(response?.messages)) {
      return sendChatbotResponseBatch(response, (message) => this.sendChatBotMessage(phoneNumberId, to, message, replyToWamid));
    }
    if (response?.type === 'template') {
      const phone = await PhoneNumberModel.findByPhoneNumberId(phoneNumberId);
      if (!phone) throw new Error('Chatbot WhatsApp number not found');
      assertActivePhone(phone);
      const { prepareChatbotTemplate } = await import('./chatbot/whatsappTemplateNode');
      const { record, template } = await prepareChatbotTemplate(phone, response.template_id, response.variables, response.button_payloads);
      return this.sendMessage({ user_id: phone.user_id, company_id: phone.company_id,
        phone_number_id: phone.id, campaign_id: null, to, type: 'template', template },
        { phoneNumber: phone, templateRecord: record, allowUnverifiedRecipient: true, source: 'chatbot' });
    }
    response = normalizeChatbotResponse(response);
    if (!response) {
      console.warn('[Chatbot Send] Skipped empty or non-message response', { phoneNumberId });
      return null;
    }

    const phoneNumber = await PhoneNumberModel.findByPhoneNumberId(phoneNumberId);
    if (!phoneNumber) {
      console.warn(`Phone number not found: ${phoneNumberId}`);
      return;
    }
    assertActivePhone(phoneNumber);

    try {
      let metaPayload: any = {
        messaging_product: 'whatsapp',
        to: to,
      };

      if (replyToWamid) metaPayload.context = { message_id: replyToWamid };
      metaPayload.type = response.type;
      metaPayload.interactive = response.interactive;

      // // ✅ TEXT MESSAGE
      if (response.type === 'text') {
        metaPayload.type = 'text';
        metaPayload.text = {
          body: response.text,
        };
      }

      if (['image', 'video', 'audio', 'document', 'sticker'].includes(response.type)) {
        Object.assign(metaPayload, buildChatbotMediaMessage(response));
      }

      console.log('Meta Payload Message Service', JSON.stringify(metaPayload));
      const metaResponse = await MetaService.sendMessage(phoneNumberId, metaPayload);

      console.log('✅ Message Sent:', metaResponse);

      const message = await MessageModel.create({
        user_id: phoneNumber.user_id,
        company_id: phoneNumber.company_id,
        profile_name: '',
        phone_number_id: phoneNumber.id,
        wamid: metaResponse.messages[0].id,
        direction: 'outbound',
        type: metaPayload.type,
        from_phone: phoneNumber.display_phone_number,
        to_phone: to,
        status: 'sent',
        content: metaPayload,
        context: '',
        delivered_at: new Date(),
      });

      console.log('chatbot mesage', message);

      return metaResponse.data;
    } catch (error: any) {
      console.error('❌ Send Message Error:', error?.response?.data || error.message);
      return null;
    }
  }

  async bulkSendMessages(userId: string, messages: BulkSendMessageDto[], apiRequestId?: string) {
    // Validate messages array length
    if (!Array.isArray(messages) || messages.length === 0) {
      throw new HTTP400Error({ message: 'Messages array cannot be empty' });
    }

    if (messages.length > 1000) {
      throw new HTTP400Error({ message: 'Maximum 1000 messages allowed per request' });
    }

    // Validate before database work, then resolve each distinct sender in one account-scoped query.
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (!msg || !msg.phone_number_id || !msg.to || !msg.type ||
          !['string', 'number'].includes(typeof msg.phone_number_id)) {
        throw new HTTP400Error({
          message: `Message at index ${i}: Phone number ID, recipient, and message type are required`,
        });
      }
    }
    const user = await userModel.findById(userId);
    if (!user) throw new HTTP404Error({ message: 'User not found' });
    const identifiers = [...new Set(messages.map(msg => String(msg.phone_number_id)))];
    const phones = await PhoneNumberModel.findOwnedByIdentifiers(userId, user.company_id, identifiers);
    const available = new Set(phones.flatMap(phone => [phone.id, phone.phone_number_id]));
    if (identifiers.some(id => !available.has(id))) {
      throw new HTTP404Error({ message: 'Phone number not found in your account' });
    }
    phones.forEach(assertActivePhone);

    // Calculate total estimated cost
    // const totalEstimatedCost = messages.reduce((sum, msg) => {
    //   return sum + this.calculateMessageCost(msg.type);
    // }, 0);

    // Check if company has sufficient credits
    // if (company.credit_balance < totalEstimatedCost) {
    //   throw new HTTP400Error({
    //     message: `Insufficient credits. Required: ${totalEstimatedCost.toFixed(2)}, Available: ${company.credit_balance.toFixed(2)}`,
    //   });
    // }

    const normalizedMessages = messages.map((msg) => ({
      ...msg,
      user_id: userId,
      company_id: user.company_id,
      // API audit IDs must not be supplied by a caller or link to an older message.
      messageUUID: !apiRequestId && msg.messageUUID && uuidValidate(msg.messageUUID) ? msg.messageUUID : uuidv4(),
    }));

    // Add job to queue
    if (apiRequestId) await ApiRequestLogModel.reserveMessages(apiRequestId,
      normalizedMessages.map((msg, index) => ({ id: msg.messageUUID, body: messages[index] })));
    let job;
    try {
      job = await bulkMessageSendQueue.add('bulk-send', {
        userId, messages: normalizedMessages, ...(apiRequestId ? { apiRequestId } : {}),
      });
    } catch (error) {
      if (apiRequestId) await ApiRequestLogModel.failJob(apiRequestId, true)
        .catch(() => console.error('Could not finalize API bulk audit', { requestId: apiRequestId }));
      throw error;
    }

    return {
      job_id: job.id,
      total_messages: normalizedMessages.length,
      // estimated_cost: totalEstimatedCost,
      status: 'queued',
      message: 'Bulk message send job has been queued for processing',
      messages: normalizedMessages.map((msg) => ({
        message_id: msg.messageUUID,
        to: msg.to,
        status: 'queued',
      })),
    };
  }

  /**
   * Get message statistics
   */
  async getMessageStats(companyId: string, fromDate?: Date, toDate?: Date) {
    return MessageModel.getMessageStats(companyId, fromDate, toDate);
  }

  async getMessagesConversation(userId: string, phone_number_id: any) {
    return MessageModel.getMessagesConversation(userId, phone_number_id);
  }

  async getLeadConversations(leadNumber: any, phone_number_id: any, userId: string) {
    return MessageModel.getLeadConversations(leadNumber, phone_number_id, userId);
  }

  //   async getUserDetails(userId:string,query:any){
  //     const userId = 'YOUR_USER_ID';

  // const query = knex('users as u')
  //   .where('u.id', userId)

  //   .leftJoin(
  //     knex('campaigns')
  //       .select('user_id')
  //       .count('* as total_campaigns')
  //       .groupBy('user_id')
  //       .as('cc'),
  //     'cc.user_id',
  //     'u.id'
  //   )

  //   .leftJoin(
  //     knex('contacts')
  //       .select('user_id')
  //       .count('* as active_contacts')
  //       .groupBy('user_id')
  //       .as('ct'),
  //     'ct.user_id',
  //     'u.id'
  //   )

  //   .leftJoin(
  //     knex('contact_lists')
  //       .select('user_id')
  //       .count('* as total_leads')
  //       .groupBy('user_id')
  //       .as('lc'),
  //     'lc.user_id',
  //     'u.id'
  //   )

  //   .leftJoin(
  //     knex('messages')
  //       .select('user_id')
  //       .sum({
  //         messages_sent: knex.raw("CASE WHEN direction = 'sent' THEN 1 ELSE 0 END"),
  //       })
  //       .sum({
  //         messages_received: knex.raw("CASE WHEN direction = 'received' THEN 1 ELSE 0 END"),
  //       })
  //       .groupBy('user_id')
  //       .as('mc'),
  //     'mc.user_id',
  //     'u.id'
  //   )

  //   .leftJoin('campaigns as c', 'c.user_id', 'u.id')
  //   .leftJoin('subscription_plans as p', 'p.id', 'u.plan_id')

  //   .select(
  //     'u.id',
  //     'u.name',
  //     knex.raw('COALESCE(lc.total_leads, 0) as total_leads'),
  //     knex.raw('COALESCE(mc.messages_sent, 0) as messages_sent'),
  //     knex.raw('COALESCE(mc.messages_received, 0) as messages_received'),
  //     knex.raw('COALESCE(cc.total_campaigns, 0) as total_campaigns'),
  //     knex.raw('COALESCE(ct.active_contacts, 0) as active_contacts'),
  //     knex.raw(`COALESCE(json_agg(DISTINCT c.*) FILTER (WHERE c.id IS NOT NULL), '[]') as campaigns`),
  //     'p.*'
  //   )

  //   .groupBy(
  //     'u.id',
  //     'p.id',
  //     'cc.total_campaigns',
  //     'ct.active_contacts',
  //     'lc.total_leads',
  //     'mc.messages_sent',
  //     'mc.messages_received'
  //   );
  //   }
}

export default new MessageService();
