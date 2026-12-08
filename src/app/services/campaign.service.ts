import contactOptOut from './contactOptOut.service';
import { validate as isUUID } from 'uuid';
import { campaignContactName } from '../utils/campaignContactName';
import { campaignFailure } from '../utils/campaignFailure';
import { createOptionalCampaignPhoneResolver, campaignRecipientNumber, validateCampaignPhoneInputs } from '../utils/campaignPhone';
import planUsageService from './planUsage.service';
import { campaignPhoneIdentity, uniqueCampaignRecipients } from '../utils/campaignRecipients';
import { parseContactCustomFields, findContactFieldKey, usesContactAttributesOnly } from '../utils/contactCustomFields';
import { CAMPAIGN_IMAGE_VARIABLE, campaignHeaderImage, validateCampaignImageUrl } from '../utils/campaignImage';
import { CAMPAIGN_DOCUMENT_VARIABLE, CAMPAIGN_DOCUMENT_FILENAME_VARIABLE, campaignHeaderDocument, validateCampaignDocumentUrl, validateCampaignDocumentFilename } from '../utils/campaignDocument';
import { getMessageError } from '@surefy/console/app/utils/messageError';
import CampaignModel from '../models/campaign.model';
import CampaignMessageModel from '../models/campaignMessage.model';
import ContactService from './contact.service';
import TemplateModel from '../models/template.model';
import MessageService from './message.service';
import MetaService from './meta.service';
import ContactModel from '../models/contact.model';
import ContactTagModel from '../models/contactTag.model';
import ContactListModel from '../models/contactList.model';
import PhoneNumberModel from '../models/phoneNumber.model';
import HTTP400Error from '@surefy/exceptions/HTTP400Error';
import HTTP404Error from '@surefy/exceptions/HTTP404Error';
import { campaignExecutionQueue } from '../../queues/campaignExecution.queue';
import { getCampaignSenderCooldown } from '../../queues/campaignPacing';
import * as fs from 'fs';
import campaignModel from '../models/campaign.model';
import { v4 as uuidv4 } from "uuid";
import { uploadImage } from '@surefy/config/firebase.config';
import db from '@surefy/database';
import type { Knex } from 'knex';
import phoneNumberModel from '../models/phoneNumber.model';


type ParameterMapping = Record<string, string | {
  field?: string;
  value?: string;
  fallbackValue?: string | null;
}>;

interface CreateCampaignData {
  name: string;
  description?: string;
  phone_number_id: string;
  template_id: string;
  country_code?: string | number;
  contact_filters?: {
    tag_ids?: string[];
    tags?: string[];            // tag names sent by frontend
    list_ids?: string[];
    contactNumber?: Array<string | number>;   // direct phone numbers sent by frontend
    exclude_invalid?: boolean;
    attributes?: Record<string, any>;
  };
  parameter_mapping?: ParameterMapping;
  media_uploads?: Array<{ type: string; media_id?: string; url?: string; link?: string }>;
  scheduled_at?: Date | 'now';
  send_immediately?: boolean;   // frontend sends this flag
}

import { assertActivePhone } from '../utils/activePhone';

class CampaignService {
  async previewRecipients(userId: string, companyId: string,
    data: Pick<CreateCampaignData, 'phone_number_id' | 'contact_filters' | 'country_code'>) {
    return this.createCampaign(userId, companyId, { ...data, name: '', template_id: '' }, true);
  }

  /**
   * Create a new campaign
   */
  async createCampaign(userId: string, companyId: string, data: CreateCampaignData, preview = false,
    onCreated?: (campaign: any, trx: Knex.Transaction) => Promise<void>): Promise<any> {
    if (!userId || !companyId) throw new HTTP400Error({ message: 'User and company context are required' });
    try { validateCampaignPhoneInputs(data.contact_filters, data.country_code); }
    catch (error: any) { throw new HTTP400Error({ message: error.message, details: error.details }); }
    if (!preview) this.resolveTemplateVariables({}, data.parameter_mapping ?? {});
    // Verify template exists
    const template = preview ? undefined : await TemplateModel.findById(data.template_id);
    const phoneNumberId = await phoneNumberModel.findByPhoneNumberId(data.phone_number_id)
    if (!phoneNumberId || phoneNumberId.user_id !== userId || phoneNumberId.company_id !== companyId) {
      throw new HTTP404Error({ message: 'Campaign cannot be created: the selected sending phone number is not connected to your user account.' });
    }
    if (!preview) assertActivePhone(phoneNumberId);
    if (data.contact_filters?.list_ids) {
      const listIds = [...new Set(data.contact_filters.list_ids)];
      const lists = await ContactListModel.findSelectedForPhone(userId, companyId, phoneNumberId.id, listIds);
      if (lists.length !== listIds.length) {
        throw new HTTP400Error({
          message: 'Select contact lists that belong to your account and the selected sending phone number.',
          details: { code: 'CAMPAIGN_CONTACT_LIST_NOT_AVAILABLE', field: 'contact_filters.list_ids',
            required_action: 'SELECT_CONTACT_LIST' },
        });
      }
    }
    if (!preview && !template) {
      throw new HTTP404Error({ message: 'Template not found' });
    }


    if (!preview && template!.status !== 'APPROVED') {
      throw new HTTP400Error({ message: 'Template must be approved before use in campaigns' });
    }

    const documentMappingKey = [CAMPAIGN_DOCUMENT_VARIABLE, CAMPAIGN_DOCUMENT_FILENAME_VARIABLE]
      .find(key => Object.prototype.hasOwnProperty.call(data.parameter_mapping || {}, key));
    if (!preview && documentMappingKey &&
        !template!.components?.some((component: any) => component.type === 'HEADER' && component.format === 'DOCUMENT')) {
      throw new HTTP400Error({
        message: `${documentMappingKey} requires a template with a DOCUMENT header`,
        details: { code: 'CAMPAIGN_DOCUMENT_HEADER_REQUIRED', field: `parameter_mapping.${documentMappingKey}` },
      });
    }

    if (!preview && Object.prototype.hasOwnProperty.call(data.parameter_mapping || {}, CAMPAIGN_IMAGE_VARIABLE) &&
        !template!.components?.some((component: any) => component.type === 'HEADER' && component.format === 'IMAGE')) {
      throw new HTTP400Error({
        message: 'header_image_url requires a template with an IMAGE header',
        details: { code: 'CAMPAIGN_IMAGE_HEADER_REQUIRED', field: 'parameter_mapping.header_image_url' },
      });
    }

    // ── Resolve tag names → tag IDs ──────────────────────────────────────
    // Resolve names and legacy UUIDs in `tags` to the IDs used by contact filtering.
    const filters = { exclude_invalid: false, ...(data.contact_filters || {}), contactNumber: data.contact_filters?.contactNumber?.map(String) };

    for (const key of ['tags', 'tag_ids'] as const) {
      const values = filters[key];
      if (values !== undefined && (!Array.isArray(values) || values.some(value =>
        typeof value !== 'string' || !value.trim() || (key === 'tag_ids' && !isUUID(value.trim()))))) {
        throw new HTTP400Error({ message: `contact_filters.${key} must be an array of ${key === 'tag_ids' ? 'tag UUIDs' : 'tag names or UUIDs'}` });
      }
    }
    const selectedTags = [...(filters.tag_ids || []), ...(filters.tags || [])].map(value => value.trim());
    if (selectedTags.length) {
      const ids = [...new Set(selectedTags.filter(isUUID).map(value => value.toLowerCase()))];
      const names = [...new Set(selectedTags.filter(value => !isUUID(value)).map(value => value.toLowerCase()))];
      const tags = await ContactTagModel.findForCampaign(userId, companyId, ids, names);
      if (ids.some(id => !tags.some(tag => tag.id === id)) ||
          names.some(name => !tags.some(tag => tag.name.trim().toLowerCase() === name))) {
        throw new HTTP400Error({
          message: 'Campaign cannot be created: some selected contact tags are unavailable in your account. Select existing tags and try again.',
          details: { code: 'CAMPAIGN_CONTACT_TAGS_NOT_FOUND', field: 'contact_filters.tag_ids' },
        });
      }
      filters.tag_ids = [...new Set(tags.map(tag => tag.id))];
    }

    // ── Auto-create external contact numbers ─────────────────────────────
    // If the frontend passed specific phone numbers, ensure they exist in the DB
    let canonicalRecipientNumbers: string[] | undefined;
    let previewNewContacts: any[] = [];
    if (filters.contactNumber && filters.contactNumber.length > 0) {
      // Infer only from the supplied international number; never default to the sender's country.
      const submittedNumbers = [...new Set(filters.contactNumber)];
      const countryCode = data.country_code === undefined ? undefined : String(data.country_code);
      const resolveWithoutContacts = createOptionalCampaignPhoneResolver([], countryCode);
      const lookupNumbers = new Set(submittedNumbers);
      for (const value of submittedNumbers) {
        try {
          const resolved = resolveWithoutContacts(value);
          // Include inferred international identities, e.g. national trunk-prefix input + country hint.
          lookupNumbers.add('+' + campaignRecipientNumber(resolved.phone_number, resolved.country_code));
        } catch (error) {
          throw new HTTP400Error({ message: `Invalid campaign recipient: ${error instanceof Error ? error.message : 'invalid number'}` });
        }
      }
      const savedContacts = await ContactModel.findCampaignPhoneCandidates(userId, companyId, [...lookupNumbers], phoneNumberId.id);
      const senderContacts = savedContacts.filter((contact: any) => contact.phone_number_id === phoneNumberId.id);
      const resolvePhone = createOptionalCampaignPhoneResolver(senderContacts, countryCode);
      const matchedNumbers = new Set<string>();
      const normalizedPhones = new Map<string, string | null>();
      for (const value of submittedNumbers) {
        try {
          const resolvedPhone = resolvePhone(value);
          const parsed = { ...resolvedPhone, phone_number: campaignRecipientNumber(resolvedPhone.phone_number, resolvedPhone.country_code) };
          if (parsed.contact) {
            matchedNumbers.add(parsed.phone_number);
          }
          normalizedPhones.set(parsed.phone_number, parsed.country_code);
        } catch (error) {
          throw new HTTP400Error({
            message: `Invalid campaign recipient: ${error instanceof Error ? error.message : 'invalid number'}`,
          });
        }
      }
      canonicalRecipientNumbers = [...normalizedPhones.keys()];
      filters.contactNumber = canonicalRecipientNumbers;

      // The scoped candidate lookup already contains exact stored-number matches.
      const requestedNumbers = new Set(canonicalRecipientNumbers);
      const existingContacts = senderContacts.filter((contact: any) =>
        requestedNumbers.has(String(contact.phone_number).replace(/[^0-9]/g, '')));
      const existingNumbers = new Set(existingContacts.map((c: any) => campaignRecipientNumber(c.phone_number, c.country_code)));

      // 3. Filter missing numbers
      const missingNumbers = canonicalRecipientNumbers.filter(
        (num: string) => !existingNumbers.has(num) && !matchedNumbers.has(num)
      );

      // 4. Bulk create missing numbers as new contacts
      if (missingNumbers.length > 0) {
        console.log(`[Campaign] Auto-creating ${missingNumbers.length} external contacts`);
        const newContacts = missingNumbers.map((num: string) => ({
          user_id: userId,
          company_id: companyId,
          phone_number_id:phoneNumberId.id,
          phone_number: "+" + num,
          country_code: normalizedPhones.get(num),
          name: null, // The recipient's name is unknown; let the configured variable fallback apply.
          is_valid: true,
          attributes: {},
        }));
        if (preview) {
          // New contacts have no list/tag relations or custom attributes yet.
          if (!filters.list_ids?.length && !filters.tag_ids?.length &&
              !Object.keys(filters.attributes || {}).length) {
            previewNewContacts = newContacts.map(contact => ({ ...contact, id: null }));
          }
        } else {
          await planUsageService.run(userId, 'Contact', async trx => {
            // Keep parameter counts and returned rows bounded inside one quota transaction.
            for (let offset = 0; offset < newContacts.length; offset += 200) {
              await ContactModel.bulkCreate(newContacts.slice(offset, offset + 200), trx);
            }
          }, newContacts.length);
        }
      }
    }

    // Get contacts based on filters
    const matchingContacts = await ContactService.getContactsByFilters(userId, companyId, filters, phoneNumberId.id);
    const contacts = [...matchingContacts, ...previewNewContacts].filter(contact => contact.phone_number_id === phoneNumberId.id);
    const excludedNumbers = await contactOptOut.excluded(companyId, userId, phoneNumberId.id);
    const requestedNumbers = canonicalRecipientNumbers ? new Set(canonicalRecipientNumbers) : undefined;
    const contactList = uniqueCampaignRecipients((await contacts).filter(contact =>
      !excludedNumbers.has(campaignRecipientNumber(contact.phone_number, contact.country_code)) &&
      (!requestedNumbers || requestedNumbers.has(campaignRecipientNumber(contact.phone_number, contact.country_code)))));
    if (canonicalRecipientNumbers) filters.contactNumber = canonicalRecipientNumbers;
    console.log('Found contacts for campaign:', contactList.length);

    if (preview) {
      return {
        total_recipients: contactList.length,
        contacts: contactList.map(contact => ({
          id: contact.id,
          name: campaignContactName(contact) ?? null,
          phone_number: contact.phone_number,
          country_code: contact.country_code,
          recipient_number: campaignRecipientNumber(contact.phone_number, contact.country_code),
          email: contact.email ?? null,
          attributes: parseContactCustomFields(contact.attributes ?? {}, `Contact ${contact.id} attributes`),
          ...(usesContactAttributesOnly({ user_id: userId, company_id: companyId }) ? {} : {
            custom_fields: parseContactCustomFields(contact.custom_fields ?? {}, `Contact ${contact.id} custom_fields`),
          }),
          is_valid: contact.is_valid,
        })),
      };
    }

    if (contactList.length === 0) {
      const matchingRequested = contacts.filter(contact => !requestedNumbers ||
        requestedNumbers.has(campaignRecipientNumber(contact.phone_number, contact.country_code)));
      const optedOut = matchingRequested.length > 0 && matchingRequested.every(contact =>
        excludedNumbers.has(campaignRecipientNumber(contact.phone_number, contact.country_code)));
      throw new HTTP400Error({
        message: optedOut
          ? 'Campaign cannot be created: all matching contacts have opted out for the selected sending phone number.'
          : filters.contactNumber?.length
            ? 'Campaign cannot be created: none of the selected contact numbers match your contact filters. Check the numbers, tags, lists and attributes.'
            : 'Campaign cannot be created: no contacts match the selected filters for the selected sending phone number. Select contacts connected to that phone number and try again.',
        details: {
          code: optedOut ? 'CAMPAIGN_CONTACTS_OPTED_OUT' : 'CAMPAIGN_NO_MATCHING_CONTACTS',
          phone_number_id: data.phone_number_id,
          sender_contact_phone_number_id: phoneNumberId.id,
          ...(optedOut ? { opted_out_numbers: [...new Set(matchingRequested.map(contact =>
            campaignRecipientNumber(contact.phone_number, contact.country_code)))].slice(0, 20) } : {}),
        },
      });
    }

    // ── Determine scheduled time ─────────────────────────────────────────
    let scheduledAt: Date | null = null;
    let status = 'draft';

    // Immediate campaigns are due as soon as their recipient rows are saved.
    if (data.send_immediately) {
      scheduledAt = new Date();
      status = 'scheduled';
    } else if (data.scheduled_at) {
      if (data.scheduled_at === 'now') {
        scheduledAt = new Date();
        status = 'scheduled';
      } else {
        scheduledAt = new Date(data.scheduled_at);
        status = 'scheduled';
      }
    }

    // Resolve from each full contact record before persisting or queueing the campaign.
    const recipientMessages = contactList.map(contact => {
      const variables = { ...this.resolveTemplateVariables(contact, data.parameter_mapping || {}) };
      if (Object.prototype.hasOwnProperty.call(variables, CAMPAIGN_IMAGE_VARIABLE)) {
        variables[CAMPAIGN_IMAGE_VARIABLE] = validateCampaignImageUrl(variables[CAMPAIGN_IMAGE_VARIABLE], contact.id);
      }
      if (Object.prototype.hasOwnProperty.call(variables, CAMPAIGN_DOCUMENT_VARIABLE)) {
        variables[CAMPAIGN_DOCUMENT_VARIABLE] = validateCampaignDocumentUrl(variables[CAMPAIGN_DOCUMENT_VARIABLE], contact.id);
      }
      if (Object.prototype.hasOwnProperty.call(variables, CAMPAIGN_DOCUMENT_FILENAME_VARIABLE)) {
        variables[CAMPAIGN_DOCUMENT_FILENAME_VARIABLE] = validateCampaignDocumentFilename(variables[CAMPAIGN_DOCUMENT_FILENAME_VARIABLE], contact.id);
      }
      return { contact_id: contact.id, status: 'pending', template_variables: variables };
    });

    // Create campaign
    const campaign = await planUsageService.run(userId, 'Campaign', async trx => {
      const createdCampaign = await CampaignModel.create({
        user_id:userId,
        company_id:companyId,
        phone_number_id: data.phone_number_id,
        template_id: data.template_id,
        name: data.name,
        description: data.description,
        status,
        total_recipients: contactList.length,
        template_params: template!.components,
        parameter_mapping: data.parameter_mapping || {},
        media_uploads: data.media_uploads || [],
        contact_filters: filters,
        scheduled_at: scheduledAt,
      }, trx);

      // Create campaign_messages entries for each contact
      const campaignMessages = recipientMessages.map(message => ({
        ...message,
        campaign_id: createdCampaign.id,
      }));

      await CampaignMessageModel.bulkCreate(campaignMessages, trx);
      // Integration request receipts commit with the campaign, before anything can be sent.
      if (onCreated) await onCreated(createdCampaign, trx);
      return createdCampaign;
    });

    // All recipient writes above have completed, so the worker can start now.
    // This also avoids waiting for the scheduled-campaign scan or a separate /start call.
    if (data.send_immediately || data.scheduled_at === 'now') {
      console.log(`[Campaign] Auto-queueing campaign ${campaign.id} for immediate execution`);
      await campaignExecutionQueue.add(
        `campaign-${campaign.id}`,
        {
          campaignId: campaign.id,
          userId,
          companyId,
        },
        { jobId: campaign.id }
      );
    }

    return campaign;
  }

  /**
   * Resolve template variables from each recipient's columns and nested fields.
   */
  private resolveTemplateVariables(contact: any, mapping: ParameterMapping): Record<string, string | null> {
    if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) {
      throw new HTTP400Error({ message: 'parameter_mapping must be an object' });
    }
    const variables: Record<string, string | null> = {};
    const attributesOnly = usesContactAttributesOnly(contact);
    const own = (object: any, key: string) => object && Object.prototype.hasOwnProperty.call(object, key);
    // Some older rows contain a JSON string instead of an object. Decode each
    // referenced container once per recipient.
    const fieldObjects = new Map<string, Record<string, unknown>>();
    const contactFields = (key: string): Record<string, unknown> => {
      if (attributesOnly) key = 'attributes';
      if (!fieldObjects.has(key)) {
        fieldObjects.set(key, parseContactCustomFields(contact[key] ?? {}, `Contact ${contact.id ?? '(preview)'} ${key}`)!);
      }
      return fieldObjects.get(key)!;
    };
    const readPath = (source: any, path: string): { found: boolean; value?: unknown } => {
      let remaining = path;
      while (source != null) {
        // Prefer exact keys so custom field names containing dots still work.
        const matched = source === contact ? (own(source, remaining) ? remaining : undefined) : findContactFieldKey(source, remaining, attributesOnly);
        if (matched !== undefined) return { found: true, value: source[matched] };
        const separator = remaining.indexOf('.');
        if (separator < 1) break;
        const segment = remaining.slice(0, separator);
        const key = source === contact ? (own(source, segment) ? segment : undefined) : findContactFieldKey(source, segment, attributesOnly);
        if (key === undefined) break;
        source = source === contact && ['custom_fields', 'attributes'].includes(key)
          ? contactFields(key) : source[key];
        remaining = remaining.slice(separator + 1);
      }
      return { found: false };
    };
    const fieldValue = (field: string): { found: boolean; value?: unknown } => {
      const aliases: Record<string, string> = { fullName: 'name', vb_phoneno: 'phone_number' };
      const path = field.startsWith('contact.') ? field.slice('contact.'.length) : field;
      if (['name', 'fullName', 'contactName', 'contact_name', 'Contact Name'].includes(path)) {
        return { found: true, value: campaignContactName(contact) };
      }
      for (const key of ['custom_fields', 'attributes']) {
        const prefix = `${key}.`;
        if (path.startsWith(prefix)) {
          const fieldPath = path.slice(prefix.length);
          const preferred = readPath(contactFields(key), fieldPath);
          if (preferred.value != null) return preferred;
          // Imports may store the same field in attributes while edits store it
          // in custom_fields. Always resolve against this recipient's two columns.
          const alternate = readPath(contactFields(key === 'custom_fields' ? 'attributes' : 'custom_fields'), fieldPath);
          return { found: true, value: alternate.value ?? preferred.value };
        }
      }
      if (field.startsWith('contact.')) return { found: true, value: readPath(contact, path).value };
      const key = own(aliases, field) ? aliases[field] : field;
      const column = readPath(contact, key);
      if (column.found) return column;
      let fieldMatch: { found: boolean; value?: unknown } = { found: false };
      for (const key of ['custom_fields', 'attributes']) {
        const resolved = readPath(contactFields(key), field);
        if (resolved.found) {
          if (resolved.value != null) return resolved;
          fieldMatch = resolved;
        }
      }
      if (fieldMatch.found) return fieldMatch;
      return { found: own(aliases, field) || ['name', 'phone_number', 'email'].includes(field) };
    };
    const text = (value: unknown): string | null => value == null ? null :
      typeof value === 'object' ? JSON.stringify(value) : String(value);

    for (const [templateParam, entry] of Object.entries(mapping)) {
      let value: unknown;
      if (typeof entry === 'string') {
        const resolved = fieldValue(entry);
        value = resolved.found ? resolved.value : entry;
      } else {
        if (!entry || Array.isArray(entry) || typeof entry !== 'object' ||
            Object.keys(entry).some(key => !['field', 'value', 'fallbackValue'].includes(key)) ||
            Object.entries(entry).some(([key, value]) => typeof value !== 'string' && !(key === 'fallbackValue' && value === null)) ||
            (entry.field !== undefined && entry.value !== undefined) ||
            (entry.field === undefined && entry.value === undefined && entry.fallbackValue === undefined) ||
            entry.field === '') {
          throw new HTTP400Error({ message: `Invalid parameter_mapping entry for ${templateParam}: use a string or { field, fallbackValue? } or { value }` });
        }
        value = entry.field !== undefined ? fieldValue(entry.field).value : entry.value;
        if (value == null) value = entry.fallbackValue ?? null;
      }
      Object.defineProperty(variables, templateParam, { value: text(value), enumerable: true, configurable: true });
    }

    return variables;
  }

  /**
   * Get campaign by ID
   */
  async getCampaignById(campaignId: string) {
    const campaign = await CampaignModel.findDetailsById(campaignId);
    if (!campaign) {
      throw new HTTP404Error({ message: 'Campaign not found' });
    }

    // Get stats
    const stats = await CampaignMessageModel.getCampaignStats(campaignId);
    campaign.stats = stats;
    campaign.sent_count = Number(stats.sent_count || 0);
    campaign.delivered_count = Number(stats.delivered_count || 0);
    campaign.read_count = Number(stats.read_count || 0);
    campaign.failed_count = Number(stats.failed_count || 0);
    campaign.pending_count = Number(stats.pending_count || 0);
    campaign.skipped_count = Number(stats.skipped_count || 0);

    if (campaign.status === 'running') {
      const job = await campaignExecutionQueue.getJob(campaignId);
      campaign.job_state = job ? await job.getState() : null;
      campaign.job_failed_reason = job?.failedReason || null;
    }

    return campaign;
  }

  /**
   * Get all campaigns for a company
   */
  async getCampaigns(userId:string, filters: any = {}) {
    const page = parseInt(filters.page) || 1;
    const limit = parseInt(filters.limit) || 20;
    const offset = (page - 1) * limit;

    let campaigns = await CampaignModel.findByUserId(userId, filters);

    const total = campaigns.length;
    campaigns = campaigns.slice(offset, offset + limit);

    return { campaigns, total, page, limit };
  }

  /**
   * Start campaign execution (queued in background)
   */
  async reBroadcastCampaign(campaignId: string) {
    throw new HTTP400Error({ message: 'Campaign retries are disabled. Failed or unconfirmed recipients will not be resent.' });
  }

  async startCampaign(campaignId: string) {
    const campaign = await CampaignModel.findById(campaignId);
    console.info('[Campaign] Start requested', { campaignId, status: campaign?.status });
    if (campaign?.status === 'failed' && !await CampaignMessageModel.getPendingCount(campaignId)) {
      await CampaignModel.completeIfNoPendingMessages(campaignId);
      return { message: 'Campaign processing is complete. Failed messages will not be retried.', campaign_id: campaignId, status: 'completed' };
    }
    if (!campaign) {
      throw new HTTP404Error({ message: 'Campaign not found' });
    }

    if (!['scheduled', 'draft', 'paused', 'failed', 'completed', 'running'].includes(campaign.status)) {
      throw new HTTP400Error({ message: `Campaign in status '${campaign.status}' cannot be started` });
    }

    // Check if the job was already queued (e.g. auto-queued by createCampaign on send_immediately).
    // If so, skip adding a duplicate to avoid BullMQ errors.
    const existingJob = await campaignExecutionQueue.getJob(campaignId);
    if (existingJob) {
      const state = await existingJob.getState();
      if (state === 'completed' || state === 'failed') {
        await existingJob.remove();
      } else {
        // A paused campaign may still have its yielded job waiting in Redis.
        if (campaign.status === 'paused') {
          if (state === 'active') throw new HTTP400Error({ message: 'Campaign is finishing its current batch; retry start shortly' });
          await existingJob.remove();
        } else {
          if (campaign.status === 'scheduled' && state === 'delayed') {
            await CampaignModel.updateStatus(campaignId, 'scheduled', { scheduled_at: new Date() });
            await existingJob.promote();
            return { message: 'Campaign queued to start now', campaign_id: campaignId, status: 'waiting' };
          }
          if (campaign.status === 'failed') {
            await CampaignModel.updateStatus(campaignId, state === 'active' ? 'running' : 'scheduled', {
              scheduled_at: new Date(), completed_at: null,
            });
          }
          console.info('[Campaign] Existing job', { campaignId, state });
          return { message: 'Campaign is already queued for execution', campaign_id: campaignId, status: state };
        }
      }
    }
    await CampaignModel.updateStatus(campaignId, 'scheduled', { scheduled_at: new Date() });

    // Queue campaign execution in background worker
    await campaignExecutionQueue.add(
      `campaign-${campaignId}`,
      {
        campaignId: campaignId,
        userId: campaign.user_id,
        companyId: campaign.company_id,
      },
      {
        jobId: campaignId, // Use campaign ID as job ID for easy tracking
      }
    );

    return {
      message: 'Campaign queued for execution successfully',
      campaign_id: campaignId,
      status: 'queued'
    };
  }
  


    /**
  //  * Start campaign execution (queued in background)
  //  */
  // async reBroadcastCampaign(campaignId: string) {
  //   const campaign = await CampaignModel.findById(campaignId);
  //   console.info('[Campaign] Start requested', { campaignId, status: campaign?.status });
  //   if (!campaign) {
  //     throw new HTTP404Error({ message: 'Campaign not found' });
  //   }

  //   if (campaign.status !== 'scheduled' && campaign.status !== 'draft' && campaign.status !== 'paused' && campaign.status === 'failed') {
  //     throw new HTTP400Error({ message: `Campaign in status '${campaign.status}' cannot be started` });
  //   }

  //   // Check if the job was already queued (e.g. auto-queued by createCampaign on send_immediately).
  //   // If so, skip adding a duplicate to avoid BullMQ errors.
  //   try {
  //     const existingJob = await campaignExecutionQueue.getJob(campaignId);
  //     if (existingJob) {
  //       const state = await existingJob.getState();
  //       console.log(`[Campaign] Job already exists for campaign ${campaignId} in state: ${state}`);
  //       return {
  //         message: 'Campaign is already queued for execution',
  //         campaign_id: campaignId,
  //         status: state,
  //       };
  //     }
  //   } catch (_) {
  //     // If we can't check the job state, proceed with adding a new job
  //   }

  //   // Queue campaign execution in background worker
  //   await campaignExecutionQueue.add(
  //     `campaign-${campaignId}`,
  //     {
  //       campaignId: campaignId,
  //       userId: campaign.user_id,
  //       companyId: campaign.company_id,
  //     },
  //     {
  //       jobId: campaignId, // Use campaign ID as job ID for easy tracking
  //     }
  //   );

  //   return {
  //     message: 'Campaign queued for execution successfully',
  //     campaign_id: campaignId,
  //     status: 'queued'
  //   };
  // }


  /**
   * Build template payload with variables
   */
  private buildTemplatePayload(template: any, variables: Record<string, any>, mediaUploads: any[] = []) {
    const components = [];
    console.log('Building template payload with variables:', variables, template, mediaUploads)

    // Process template components
    if (template.components) {
      for (const component of template.components) {
        if (component.type === 'HEADER' && component.format === 'IMAGE') {
          const image = campaignHeaderImage(variables, mediaUploads, component);
          if (image) {
            components.push({
              type: 'header',
              parameters: [{ type: 'image', image }],
            });
          }
        } else if (component.type === 'HEADER' && component.format === 'VIDEO') {
          const media = mediaUploads.find((m) => m.type === 'video');
          if (media) {
            components.push({
              type: 'header',
              parameters: [
                {
                  type: 'video',
                  video: {
                    id: media.media_id,
                  },
                },
              ],
            });
          } else if (component.example?.header_handle?.[0]) {
            // Use the template's example video URL if no media uploaded
            components.push({
              type: 'header',
              parameters: [
                {
                  type: 'video',
                  video: {
                    link: component.example.header_handle[0],
                  },
                },
              ],
            });
          }
        } else if (component.type === 'HEADER' && component.format === 'DOCUMENT') {
          const document = campaignHeaderDocument(variables, mediaUploads, component);
          if (document) {
            components.push({ type: 'header', parameters: [{ type: 'document', document }] });
          }
        } else if (component.type === 'BODY' && component.text) {
          // Extract variables from body text {{1}}, {{2}}, etc.
          const bodyVariables = this.extractTemplateVariables(component.text);
          if (bodyVariables.length > 0) {
            const parameters = bodyVariables.map((varName) => ({
              type: 'text',
              text: variables[varName] === undefined ? '' : variables[varName],
            }));

            components.push({
              type: 'body',
              parameters,
            });
          }
        }
      }
    }

    return {
      name: template.name,
      language: template.language,
      components: components.length > 0 ? components : undefined,
    };
  }

  /**
   * Extract template variables from text
   */
  private extractTemplateVariables(text: string): string[] {
    const regex = /\{\{(\d+)\}\}/g;
    const matches = [];
    let match;

    while ((match = regex.exec(text)) !== null) {
      matches.push(match[1]);
    }

    return matches;
  }

  /**
   * Pause campaign
   */
  async pauseCampaign(campaignId: string) {
    const campaign = await CampaignModel.findById(campaignId);
    if (!campaign) {
      throw new HTTP404Error({ message: 'Campaign not found' });
    }

    if (campaign.status !== 'running') {
      throw new HTTP400Error({ message: 'Only running campaigns can be paused' });
    }

    await CampaignModel.updateStatus(campaignId, 'paused');
    return { message: 'Campaign paused successfully' };
  }

  /**
   * Resume campaign (re-queue for execution)
   */
  async resumeCampaign(campaignId: string) {
    const campaign = await CampaignModel.findById(campaignId);
    console.log('Resuming campaign:', campaign);
    if (!campaign) {
      throw new HTTP404Error({ message: 'Campaign not found' });
    }

    if (campaign.status !== 'paused') {
      throw new HTTP400Error({ message: 'Only paused campaigns can be resumed' });
    }

    const existingJob = await campaignExecutionQueue.getJob(campaignId);
    if (existingJob) {
      const state = await existingJob.getState();
      if (state === 'active') throw new HTTP400Error({ message: 'Campaign is still finishing its current batch. Retry resume shortly.' });
      await existingJob.remove();
    }
    await CampaignModel.updateStatus(campaignId, 'scheduled', { scheduled_at: new Date() });
    await campaignExecutionQueue.add(`campaign-${campaignId}`, {
      campaignId, userId: campaign.user_id, companyId: campaign.company_id,
    }, { jobId: campaignId });

    return {
      message: 'Campaign queued for resumption successfully',
      campaign_id: campaignId,
    };
  }

  /**
   * Test campaign - send to a single test number
   */
  async testCampaign(campaignId: string, testPhoneNumber: string) {
    const campaign = await CampaignModel.findById(campaignId);
    if (!campaign) {
      throw new HTTP404Error({ message: 'Campaign not found' });
    }

    // Get template
    const template = await TemplateModel.findById(campaign.template_id);
    if (!template) {
      throw new HTTP404Error({ message: 'Template not found' });
    }

    // Create a mock contact for testing
    const mockContact = {
      phone_number: testPhoneNumber,
      name: 'Test User',
      email: 'test@example.com',
      attributes: {},
    };

    // Resolve variables
    const variables = this.resolveTemplateVariables(mockContact, campaign.parameter_mapping || {});

    // Build template payload
    const templatePayload = this.buildTemplatePayload(template, variables, campaign.media_uploads);

    const messageUUID = uuidv4();

    // Send test message
    const message = await MessageService.sendMessage({
      messageUUID,
      user_id: campaign.user_id,
      company_id: campaign.company_id,
      campaign_id: campaign.id,
      phone_number_id: campaign.phone_number_id,
      to: testPhoneNumber,
      type: 'template',
      template: templatePayload,
    }, { source: 'campaign-test' });

    return {
      message: 'Test message sent successfully',
      message_id: message.id,
      variables,
      template: templatePayload,
    };
  }

  /**
   * Get campaign execution progress
   */
  async getCampaignProgress(campaignId: string) {
    const campaign = await CampaignModel.findById(campaignId);
    if (!campaign) {
      throw new HTTP404Error({ message: 'Campaign not found' });
    }

    // Get job progress from BullMQ if campaign is running
    let jobProgress = null;
    if (campaign.status === 'scheduled' || campaign.status === 'running' || campaign.status === 'queued' || campaign.status === 'failed') {
      const job = await campaignExecutionQueue.getJob(campaignId);
      if (job) {
        jobProgress = {
          progress: await job.progress,
          state: await job.getState(),
          failed_reason: job.failedReason || null,
          queued_at: new Date(job.timestamp).toISOString(),
          first_processed_at: job.processedOn ? new Date(job.processedOn).toISOString() : null,
          attempts_made: job.attemptsMade,
        };
      }
    }

    const stats = await CampaignMessageModel.getCampaignStats(campaignId);
    const pendingCount = Number(stats.pending_count || 0);
    const totalCount = Number(stats.total_count || 0);
    const processedCount = Math.max(0, totalCount - pendingCount);
    const deferredCount = await CampaignMessageModel.getDeferredCount(campaignId);
    const [nextRetryAt, senderCooldownMs] = await Promise.all([
      deferredCount > 0 ? CampaignMessageModel.getNextRetryAt(campaignId) : Promise.resolve(null),
      campaign.status === 'running' ? getCampaignSenderCooldown(campaign.phone_number_id) : Promise.resolve(0),
    ]);

    return {
      campaign_id: campaignId,
      status: campaign.status,
      progress_percentage: totalCount ? Math.round(processedCount / totalCount * 10000) / 100 : 0,
      processed_count: processedCount,
      job_state: jobProgress?.state || null,
      job_queued_at: jobProgress?.queued_at || null,
      job_first_processed_at: jobProgress?.first_processed_at || null,
      job_attempts_made: jobProgress?.attempts_made ?? null,
      failure_reason: campaign.failure_reason || jobProgress?.failed_reason || null,
      job_failed_reason: jobProgress?.failed_reason || null,
      total_recipients: campaign.total_recipients,
      sent_count: Number(stats.sent_count || 0),
      delivered_count: Number(stats.delivered_count || 0),
      read_count: Number(stats.read_count || 0),
      failed_count: Number(stats.failed_count || 0),
      skipped_count: Number(stats.skipped_count || 0),
      invalid_numbers_count: campaign.invalid_numbers_count || 0,
      pending_count: pendingCount,
      pending_ready_count: Math.max(0, pendingCount - deferredCount),
      deferred_count: deferredCount,
      next_retry_at: nextRetryAt,
      sender_cooldown_ms: senderCooldownMs,
      stats,
    };
  }

  /**
   * Get campaign messages info
   */
  async getCampaignMessagesInfo(campaignId: string, status?: string | undefined,page?:number,pageSize?:number) {
    const campaign = await CampaignModel.findById(campaignId);
    if (!campaign) {
      throw new HTTP404Error({ message: 'Campaign not found' });
    }

    const messagesInfo = await CampaignMessageModel.getCampaignMessageStatus(campaignId, status,page,pageSize);
    return { ...messagesInfo, data: messagesInfo.data.map((message: any) => ({
      ...message, failure: campaignFailure(message.status, message.errorCode, message.errorMessage),
    })) };
  }

  /**
   * Campaign Button Click Rate
   */
  async buttonClickRateInfo(campaignId:string,page?:number,pageSize?:number){
    const campaign = await CampaignModel.findById(campaignId)
    if(!campaign){
      throw new HTTP404Error({ message: 'Campaign not found' });
    }

    const messageInfo = await CampaignMessageModel.buttonClickRateInfo(campaignId,page,pageSize)
    return messageInfo
  }

  /**
   * Failure Stats
   */
  async failureMessageStats(campaignId:string){
    const campaign = await CampaignModel.findById(campaignId)
    if(!campaign){
      throw new HTTP404Error({ message: 'Campaign not found' });
    }
    const failureStats = await CampaignMessageModel.failureMessageStats(campaignId)
    return failureStats.map((row: any) => ({ ...row, total: Number(row.total),
      failure: campaignFailure('failed', row.error_code, row.error_message) }));
  }

  async failureMessageInfo(campaignId:string,error:any,page?:number,pageSize?:number){
    const campaign = await CampaignModel.findById(campaignId)
    if(!campaign){
      throw new HTTP404Error({ message: 'Campaign not found' });
    }
    const failureStats = await CampaignMessageModel.failureMessageInfo(campaignId,error,page,pageSize)
    return failureStats
  }


  /**
   * Get campaign statistics
   */
  async getCampaignStats(campaignId: string) {
    const campaign = await CampaignModel.findById(campaignId);
    if (!campaign) {
      throw new HTTP404Error({ message: 'Campaign not found' });
    }

    const [stats, failures] = await Promise.all([
      CampaignMessageModel.getCampaignStats(campaignId),
      this.failureMessageStats(campaignId),
    ]);
    const totalCount = Number(stats.total_count || 0);
    const processedCount = Math.max(0, totalCount - Number(stats.pending_count || 0));

    return {
      campaign_id: campaignId,
      name: campaign.name,
      status: campaign.status,
      failure_reason: campaign.failure_reason || null,
      total_recipients: campaign.total_recipients,
      sent_count: stats.sent_count,
      delivered_count: stats.delivered_count,
      read_count: stats.read_count,
      failed_count: stats.failed_count,
      pending_count: stats.pending_count,
      skipped_count: stats.skipped_count,
      processed_count: processedCount,
      progress_percentage: totalCount ? Math.round(processedCount / totalCount * 10000) / 100 : 0,
      failure_breakdown: failures,
      invalid_numbers_count: campaign.invalid_numbers_count,
      total_cost: stats.total_cost,
      scheduled_at: campaign.scheduled_at,
      started_at: campaign.started_at,
      completed_at: campaign.completed_at,
      detailed_stats: stats,
    };
  }

  /**
   * Delete campaign
   */
  async deleteCampaign(campaignId: string) {
    const campaign = await CampaignModel.findById(campaignId);
    if (!campaign) {
      throw new HTTP404Error({ message: 'Campaign not found' });
    }

    if (campaign.status === 'running') {
      throw new HTTP400Error({ message: 'Cannot delete a running campaign. Please pause it first.' });
    }

    const deleteCampaign:any = await CampaignModel.delete(campaignId);
    return { message: 'Campaign deleted successfully', deleteCampaign};
  }

  /**
   * Upload media for campaign template
   */
  async uploadMedia(companyId: string, phoneNumberId: string, file: any, type: string) {
    let metaPhoneNumberId = phoneNumberId;
    if (phoneNumberId) {
      const phoneRecord = await PhoneNumberModel.findByPhoneNumberId(phoneNumberId);
      if (phoneRecord?.phone_number_id) {
        metaPhoneNumberId = phoneRecord.phone_number_id;
      }
    }

    // Upload to Meta Messages Media API (for campaigns)
    const metaResponse = await MetaService.uploadMedia(metaPhoneNumberId, file, type);
    const media_url = await uploadImage(file);

    console.log("Media Url", media_url);

    // Upload to Meta Resumable Upload API (for template creation sample handle)
    let handle = null;
    try {
      handle = await MetaService.uploadTemplateMedia(file, metaPhoneNumberId);
      console.log("Generated Meta Template Handle:", handle);
    } catch (error: any) {
      console.warn("Could not generate template resumable upload handle:", error.response?.data || error.message);
    }

    return {
      media_id: metaResponse.id,
      media_url: media_url,
      handle: handle,
      type,
    };
  }

  /**
   * Process campaign message status updates from webhooks
   */
  async handleMessageStatusUpdate(messageId: string, status: string, timestamp: Date) {
    // Find campaign message
    const campaignMessage = await CampaignMessageModel.findByMessageId(messageId);

    if (!campaignMessage) {
      return; // Not a campaign message
    }

    // Update campaign message status
    const statusMap: Record<string, string> = {
      sent: 'sent',
      delivered: 'delivered',
      read: 'read',
      failed: 'failed',
    };

    const newStatus = statusMap[status];
    if (!newStatus) return;

    await CampaignMessageModel.updateStatus(campaignMessage.id, newStatus, {
      [`${status}_at`]: timestamp,
    });

    // Update campaign counts
    const campaign = await CampaignModel.findById(campaignMessage.campaign_id);
    if (!campaign) return;

    if (status === 'delivered') {
      await CampaignModel.incrementCount(campaign.id, 'delivered_count');
    } else if (status === 'read') {
      await CampaignModel.incrementCount(campaign.id, 'read_count');
    }
  }

  /**
   * Handle invalid WhatsApp number detection from webhook
   */
  async handleInvalidNumber(contactId: string, reason: string = 'not_whatsapp') {
    await ContactModel.markAsInvalid(contactId, reason);

    // Update campaign stats for all campaigns with this contact
    const campaignMessages = await CampaignMessageModel.findPendingByContactId(contactId);

    for (const cm of campaignMessages) {
      await CampaignMessageModel.updateStatus(cm.id, 'skipped', {
        error_message: `Number marked as invalid: ${reason}`,
      });

      await CampaignModel.incrementCount(cm.campaign_id, 'invalid_numbers_count');
    }
  }

  async assignedCampaignToUser(assigned_to: string, campaignId: string) {
    const campaigns = await campaignModel.findById(campaignId);

    let assignedTo = campaigns.assigned_to || [];

    if (typeof assignedTo === 'string') {
      assignedTo = JSON.parse(assignedTo);
    }

    const updatedAssignedTo = [...new Set([...assignedTo, assigned_to])];
    return await db('campaigns')
      .where('id', campaignId)
      .update({
        assigned_to: updatedAssignedTo
      });
  }
}

export default new CampaignService();
