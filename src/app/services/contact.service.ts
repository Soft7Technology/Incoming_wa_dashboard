import MessageModel from '../models/message.model';
import { parseStoredContactPhone, parseContactPhoneUpdate } from '../utils/importPhone';
import planUsageService from './planUsage.service';
import { assessContactImport, requireContactImportCapacity, ImportAccountScope } from './contactImportLimit.service';
import { resolveImportColumn } from '../utils/importColumn';
import { normalizeCountryCodes } from '../utils/countryCode';
import ContactModel from '../models/contact.model';
import PhoneNumberModel from '../models/phoneNumber.model';
import ContactTagModel from '../models/contactTag.model';
import ContactTagRelationModel from '../models/contactTagRelation.model';
import ContactListModel from '../models/contactList.model';
import ContactListRelationModel from '../models/contactListRelation.model';
import ImportJobModel from '../models/importJob.model';
import XLSXParserService, { ImportPreviewOptions } from './xlsxParser.service';
import HTTP400Error from '@surefy/exceptions/HTTP400Error';
import HTTP404Error from '@surefy/exceptions/HTTP404Error';
import * as fs from 'fs';
import * as path from 'path';
import { filter } from 'lodash';
import db from '@surefy/database';
import { parseContactCustomFields, presentContactFields, usesContactAttributesOnly } from '../utils/contactCustomFields';
import { getDatabaseFailure, reportBackgroundError } from '@surefy/utils/databaseErrors';
import { contactImportStatus } from '../utils/contactImportStatus';
import { contactImportSource, ContactImportSource } from '../utils/contactSource';
import { contactListImportSummary } from '../utils/contactImportSummary';
import { validate as isUUID } from 'uuid';

class ContactService {
  /**
   * Create a new contact
   */
  async createContact(userId: string, companyId: string, data: any) {
    let identity;
    try { identity = parseStoredContactPhone(data.phone_number, data.country_code || ''); }
    catch (error: any) { throw new HTTP400Error({ message: error.message }); }
    const phone = identity.phone_number;
    const customFields = data.custom_fields === undefined ? undefined
      : parseContactCustomFields(data.custom_fields, 'custom_fields');

    // Check if contact already exists
    const existing = await ContactModel.findOwnedByPhone(userId, phone, data.phone_number_id, companyId, identity.country_code);
    if (existing) {
      throw new HTTP400Error({ message: 'Cannot create contact: this phone number already exists under the same user and phone number ID' });
    }

    return planUsageService.run(userId, 'Contact', async trx => {
      const contact = await ContactModel.create({
        user_id: userId,
        company_id: companyId,
        phone_number: phone,
        source: 'manually',
        phone_number_id:data.phone_number_id,
        name: data.name,
        email: data.email,
        status: data.status,
        attributes: data.attributes || {},
        ...(customFields === undefined ? {} : { custom_fields: customFields }),
        notes: data.notes,
        country_code: identity.country_code,
        is_valid: identity.is_valid
      }, trx);

      // Tags live in contact_tag_relations; they are not columns on contacts.
      // Create those relations after the contact has an id so tag filters can
      // find contacts created with tag_ids as well.
      if (Array.isArray(data.tag_ids) && data.tag_ids.length > 0) {
        const tagIds = [...new Set<string>(data.tag_ids)];
        await trx('contact_tag_relations').insert(tagIds.map(tag_id => ({ contact_id: contact.id, tag_id })));
        await trx('contact_tags').whereIn('id', tagIds).increment('contact_count', 1);
      }

      return presentContactFields(contact);
    });
  }

  /**
   * Get all contacts for a company
   */
  async getContacts(
    userId: string,
    filters: any = {},
    phoneNumberId?: string,
    companyId?: string | string[]
  ) {
    if (!userId || !companyId) {
      throw new HTTP400Error({ message: 'Company context is required to fetch contacts by phone number ID' });
    }
    if (filters.read_status !== undefined && !['all', 'read', 'unread'].includes(filters.read_status)) {
      throw new HTTP400Error({ message: 'read_status must be all, read or unread' });
    }
    if (phoneNumberId !== undefined) {
      const sender = await PhoneNumberModel.findByPhoneNumberId(phoneNumberId);
      if (!sender || sender.user_id !== userId || !(Array.isArray(companyId)
        ? companyId.includes(sender.company_id) : sender.company_id === companyId) || sender.deleted_at) {
        throw new HTTP404Error({ message: 'Phone number not found in your account' });
      }
      phoneNumberId = sender.id;
    }
    const parseBoolean = (value: unknown, name: string): boolean | undefined => {
      if (value === undefined) return undefined;
      if (value === true || value === 'true') return true;
      if (value === false || value === 'false') return false;
      throw new HTTP400Error({ message: `${name} must be true or false` });
    };
    const optedOut = parseBoolean(filters.is_opted_out, 'is_opted_out');
    const optedIn = parseBoolean(filters.opt_in_status, 'opt_in_status');
    if (optedOut !== undefined && optedIn !== undefined && optedOut === optedIn) {
      throw new HTTP400Error({ message: 'opt_in_status and is_opted_out conflict' });
    }
    const preference = optedOut ?? (optedIn === undefined ? undefined : !optedIn);
    if (filters.country_code !== undefined) {
      try {
        filters = { ...filters, country_code: normalizeCountryCodes(filters.country_code) };
      } catch (error) {
        throw new HTTP400Error({ message: error instanceof Error ? error.message : 'Invalid country_code' });
      }
    }

    const page = Number(filters.page) || 1;
    const limit = Number(filters.limit) || 20;
    const offset = (page - 1) * limit;

    // Inbox callers historically send created_at, which must mean message time,
    // not the date the contact was imported. Other contact-list sorts stay explicit.
    const requestedSort = filters.sortBy || 'created_at';
    const sortBy = filters.read_status !== undefined && requestedSort === 'created_at'
      ? 'last_message_at' : requestedSort;
    const sortOrder = String(filters.sortOrder || 'desc').toLowerCase();
    if (sortOrder !== 'asc' && sortOrder !== 'desc') {
      throw new HTTP400Error({ message: 'sortOrder must be asc or desc' });
    }

    let query = ContactModel.findWithFilters(
      userId,
      { ...filters, countryTagMatch: 'any' },
      phoneNumberId
    );

    if (companyId) {
      if (Array.isArray(companyId)) query.whereIn('contacts.company_id', companyId);
      else query.where('contacts.company_id', companyId);
    }
    if (preference !== undefined) query.where('contacts.is_opted_out', preference);

    // Country and tag filters are applied together by ContactModel.findWithFilters.

    // -------------------------
    // COUNT
    // -------------------------
    // All filters must be complete here. Count the entire matching dataset and
    // paginate a separate copy so page size and ordering cannot affect totals.
    const countQuery = filters.unpaginated ? undefined : query.clone().count("* as count").first();
    const pageQuery = query.clone();

    // -------------------------
    // FETCH CONTACTS
    // -------------------------
    const sortedQuery = ['last_message', 'last_message_at'].includes(sortBy)
      ? ContactModel.orderByLastMessage(pageQuery, sortOrder)
      : pageQuery.orderBy(sortBy, sortOrder);
    if (!['last_message', 'last_message_at'].includes(sortBy)) {
      sortedQuery.orderBy('contacts.id', 'asc');
    }
    const [totalResult, contacts] = await Promise.all([
      countQuery,
      filters.unpaginated ? sortedQuery : sortedQuery.limit(limit).offset(offset),
    ]);
    const total = filters.unpaginated ? contacts.length : Number(totalResult?.count || 0);

    // -------------------------
    // FETCH TAGS
    // -------------------------
    const contactIds = contacts.map((contact: any) => contact.id);
    const [tagsData, latestMessages] = await Promise.all([
      contacts.length ? ContactTagRelationModel.getContactsWithTags(contactIds) : [],
      MessageModel.findLatestForContacts(contacts),
    ]);
    const tagsMap = new Map(tagsData.map((item: any) => [item.contact_id, item.tags]));
    const latestByContact = new Map(latestMessages.map(row => [row.contact_id, row]));
    contacts.forEach((contact: any) => {
      if (usesContactAttributesOnly(contact)) delete contact.custom_fields;
      contact.tags = tagsMap.get(contact.id) || [];
      const summary = latestByContact.get(contact.id);
      const lastMessage = summary?.last_message ?? null;
      // Inbox counts cover incoming messages only; outgoing read receipts are separate.
      contact.read_count = Number(summary?.read_count ?? 0);
      contact.unread_count = Number(summary?.unread_count ?? 0);
      contact.read_status = contact.unread_count > 0 ? 'unread' : contact.read_count > 0 ? 'read' : null;
      const timestamp = lastMessage?.created_at ?? null;
      contact.last_message = lastMessage ? { ...lastMessage, timestamp } : null;
      // Receipts and read-state updates must not change the displayed message time.
      contact.last_message_at = timestamp;
    });

    if (filters.unpaginated) return { contacts, total: contacts.length };
    return {
      contacts,
      pagination: {
        total,
        page,
        limit,
        total_pages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Get contact by ID
   */
  async getContactById(contactId: string) {
    const contact = await ContactModel.findById(contactId);
    if (!contact) {
      throw new HTTP404Error({ message: 'Contact not found' });
    }

    // Get tags
    const tagRelations = await ContactTagRelationModel.findByContact(contactId);
    const tagIds = tagRelations.map((r) => r.tag_id);

    if (tagIds.length > 0) {
      contact.tags = await ContactTagModel.findByIds(tagIds);
    } else {
      contact.tags = [];
    }

    const [summary] = await MessageModel.findLatestForContacts([contact]);
    contact.read_count = Number(summary?.read_count ?? 0);
    contact.unread_count = Number(summary?.unread_count ?? 0);
    contact.read_status = contact.unread_count > 0 ? 'unread' : contact.read_count > 0 ? 'read' : null;

    return presentContactFields(contact);
  }

  /**
   * Update contact
   */
  async updateContact(userId:string,contactId: string, data: any) {
    const contact = await ContactModel.findById(contactId);
    if (!contact || contact.deleted_at || contact.user_id !== userId) {
      throw new HTTP404Error({ message: 'Contact not found' });
    }

    const attributes = parseContactCustomFields(data.attributes, 'attributes');
    const customFields = parseContactCustomFields(data.custom_fields, 'custom_fields');

    const updatePayload: any = {
      name: data.name,
      email: data.email,
      attributes,
      custom_fields: customFields,
      notes: data.notes,
      assigned_to: data.assigned_to,
    };
    if (data.status !== undefined) {
      updatePayload.status = data.status;
    }

    if (data.is_opted_out !== undefined) {
      if (typeof data.is_opted_out !== 'boolean') throw new HTTP400Error({ message: 'is_opted_out must be true or false' });
      updatePayload.is_opted_out = data.is_opted_out;
    }
    if (data.phone_number_id !== undefined) {
      const sender = await PhoneNumberModel.findByPhoneNumberId(data.phone_number_id);
      if (!sender || sender.user_id !== userId || sender.company_id !== contact.company_id || sender.deleted_at)
        throw new HTTP400Error({ message: 'Selected phone number ID does not belong to your account' });
      updatePayload.phone_number_id = sender.id;
    }
    if (data.phone_number !== undefined || data.country_code !== undefined) {
      try {
        const identity = parseContactPhoneUpdate(data.phone_number ?? contact.phone_number, data.country_code, contact);
        // Full edit forms resend the stored number during assignment changes.
        // Preserve validation/WhatsApp failure flags when the identity is unchanged.
        if (identity.phone_number !== contact.phone_number || identity.country_code !== contact.country_code) {
          Object.assign(updatePayload, { phone_number: identity.phone_number, country_code: identity.country_code,
            is_valid: identity.is_valid, invalid_reason: identity.is_valid ? null : 'invalid_format' });
        }
      } catch (error: any) { throw new HTTP400Error({ message: error.message }); }
    }
    if (data.phone_number !== undefined || data.country_code !== undefined || data.phone_number_id !== undefined) {
      const existing = await ContactModel.findOwnedByPhone(userId, updatePayload.phone_number ?? contact.phone_number,
        updatePayload.phone_number_id ?? contact.phone_number_id, contact.company_id,
        updatePayload.country_code ?? contact.country_code);
      if (existing && existing.id !== contactId)
        throw new HTTP400Error({ message: 'Cannot update contact: this number already exists for the selected sending phone number' });
    }
    let updated;
    try { updated = await ContactModel.update(contactId, updatePayload, contact); }
    catch (error: any) {
      if (error.code === '23505') throw new HTTP400Error({ message: 'Cannot update contact: this number already exists for the selected sending phone number' });
      throw error;
    }

    // Update tags if provided
    if (data.tag_ids !== undefined) {
      await this.syncContactTags(userId,contactId, data.tag_ids);
    }

    return presentContactFields(updated);
  }

  /**
   * Delete contact (soft delete)
   */
  async deleteContact(contactId: string) {
    const deletedCount = await ContactModel.delete(contactId);
    if (deletedCount === 0) {
      throw new HTTP404Error({ message: 'Contact not found' });
    }
  }

  /**
   * Bulk delete contacts
   */
  async bulkDeleteContacts(companyId: string, contactIds: string[], userId: string, assignedUserId?: string) {
    if (!companyId) {
      throw new HTTP400Error({ message: 'Company context is required to delete contacts' });
    }
    const deletedCount = await ContactModel.bulkDelete(companyId, contactIds, userId, assignedUserId);
    if (deletedCount === 0) {
      throw new HTTP404Error({
        message: 'No contacts were deleted: the requested IDs do not exist in your company or were already deleted',
      });
    }
    return deletedCount;
  }

  /**
   * Validate an upload and enqueue contact creation in the contact-import worker.
   */
  async queueContactImport(
    userId: string,
    companyId: string,
    phone_number_id:string,
    country_code:string,
    filePath: string,
    listName: string,
    options: {
      phoneColumn?: string;
      nameColumn?: string;
      emailColumn?: string;
      tagIds?: string[];
      source?: ContactImportSource;
    } = {}
  ) {
    const source = contactImportSource(options.source);
    // Validate the file before creating an import record
    const validation = await XLSXParserService.validateFile(filePath);
    if (!validation.valid) {
      console.log("Invalid File", validation)
      throw new HTTP400Error({ message: `Invalid XLSX file: ${validation.errors.join(', ')}` });
    }

    // Get basic file info for job tracking
    const preview = await XLSXParserService.getFilePreview(filePath);
    console.log(`File preview for import job: ${JSON.stringify(preview)}`);

    try {
      options = { ...options,
        phoneColumn: resolveImportColumn(preview.headers, options.phoneColumn),
        nameColumn: resolveImportColumn(preview.headers, options.nameColumn),
        emailColumn: resolveImportColumn(preview.headers, options.emailColumn),
      };
    } catch (error) {
      throw new HTTP400Error({ message: error instanceof Error ? error.message : 'Invalid import column' });
    }

    const parsed = await XLSXParserService.parseContactsFromFile(filePath, country_code,
      options.phoneColumn, options.nameColumn, options.emailColumn);
    requireContactImportCapacity(await assessContactImport({ userId, companyId, phoneNumberId: phone_number_id }, parsed.contacts));

    // Create import job record in database
    const importJob = await ImportJobModel.create({
      user_id: userId,
      company_id: companyId,
      phone_number_id:phone_number_id,
      country_code:country_code,
      job_type: 'contact_import',
      status: 'queued',
      file_name: path.basename(filePath),
      file_path: filePath,
      file_headers: preview.headers,
      total_rows: preview.total_rows,
      import_options: {
        execution_mode: 'worker', list_name: listName,
        source,
        phone_column: options.phoneColumn,
        name_column: options.nameColumn,
        email_column: options.emailColumn,
        tag_ids: options.tagIds,
      },
    });

    try {
      const { contactImportQueue, ensureContactImportQueueReady } = await import('../../queues/contactImport.queue');
      await ensureContactImportQueueReady();
      await contactImportQueue.add('contact-import', {
        jobId: importJob.id, companyId, phone_number_id, country_code,
        userId, filePath, listName, options,
      }, { jobId: importJob.id });
    } catch (error) {
      await ImportJobModel.markAsFailed(importJob.id, error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
    return importJob;
  }

  /**
   * Get import job status
   */
  async getImportJobStatus(jobId: string, scope?: { userId: string; companyId: string }) {
    const job = await ImportJobModel.findById(jobId);
    if (!job || job.deleted_at || (scope && (job.user_id !== scope.userId || job.company_id !== scope.companyId))) {
      throw new HTTP404Error({ message: 'Import job not found' });
    }

    // Database progress stays readable when Redis is offline or completed jobs have expired.
    let queue: Awaited<ReturnType<typeof import('../../queues/contactImport.queue').getContactImportQueueStatus>> = null;
    let queueStatus = 'not_required';
    if (job.import_options?.execution_mode !== 'api' && !['completed', 'cancelled'].includes(job.status)) {
      try {
        queue = await (await import('../../queues/contactImport.queue')).getContactImportQueueStatus(jobId);
        queueStatus = queue ? 'available' : 'missing';
      } catch (error) {
        queueStatus = 'unavailable';
        reportBackgroundError('Contact import status', error, { jobId });
      }
    }
    return {
      id: job.id,
      ...contactImportStatus(job, queue),
      queue_status: queueStatus,
      ...(queueStatus === 'unavailable' && job.status === 'failed' ? { retry_pending: null, poll_after_ms: 2000 } : {}),
      total_rows: job.total_rows,
      processed_rows: job.processed_rows,
      successful_rows: job.successful_rows,
      failed_rows: job.failed_rows,
      skipped_rows: job.skipped_rows,
      list_id: job.list_id,
      errors: job.errors,
      result: job.result,
      created_at: job.created_at,
      started_at: job.started_at,
      completed_at: job.completed_at,
      failed_at: job.failed_at,
      error_message: job.error_message,
      bull_job_state: queue?.state ?? (job.status === 'completed' && job.import_options?.execution_mode !== 'api' ? 'completed' : null),
    };
  }

  /**
   * Get all import jobs for a company
   */
  async getImportJobs(companyId: string, filters: any = {}) {
    return ImportJobModel.findByCompany(companyId, filters);
  }

  /**
   * Legacy synchronous import (kept for backward compatibility or small imports)
   * @deprecated Use queueContactImport for large imports
   */
  // async importContactsFromXLSX(
  //   companyId: string,
  //   country_code:string,
  //   userId: string,
  //   filePath: string,
  //   listName: string,
  //   options: {
  //     phoneColumn?: string;
  //     nameColumn?: string;
  //     emailColumn?: string;
  //     tagIds?: string[];
  //   } = {}
  // ) {
  //   // Validate file
  //   const validation = await XLSXParserService.validateFile(filePath);
  //   if (!validation.valid) {
  //     throw new HTTP400Error({ message: `Invalid XLSX file: ${validation.errors.join(', ')}` });
  //   }

  //   // Parse file
  //   const parseResult = await XLSXParserService.parseContactsFromFile(
  //     filePath,
  //     country_code,
  //     options.phoneColumn,
  //     options.nameColumn,
  //     options.emailColumn
  //   );

  //   // Create contact list
  //   const list = await ContactListModel.create({
  //     company_id: companyId,
  //     name: listName,
  //     file_name: path.basename(filePath),
  //     file_path: filePath,
  //     file_headers: parseResult.headers,
  //     total_contacts: parseResult.contacts.length,
  //     valid_contacts: parseResult.valid,
  //     invalid_contacts: parseResult.invalid,
  //   });

  //   const importedContacts = [];
  //   const skippedContacts = [];

  //   // Import contacts
  //   for (const contactData of parseResult.contacts) {

  //     try {
  //       // Check if contact exists
  //       let contact = await ContactModel.findByPhone(userId, contactData.phone_number);

  //       if (contact) {
  //         // Update existing contact attributes
  //         contact = await ContactModel.update(contact.id, {
  //           attributes: { ...contact.attributes, ...contactData.attributes },
  //           name: contactData.name || contact.name,
  //           email: contactData.email || contact.email,
  //         });
  //       } else {
  //         // Create new contact
  //         contact = await ContactModel.create({
  //           company_id: companyId,
  //           name: contactData.attributes.name || contactData.name || '',
  //           ...contactData,
  //         });
  //       }

  //       // Add to list
  //       await ContactListRelationModel.addContactToList(contact.id, list.id);

  //       // Add tags if specified
  //       if (options.tagIds && options.tagIds.length > 0) {
  //         await ContactTagRelationModel.bulkAddTags(contact.id, options.tagIds);

  //         // Update tag counts
  //         for (const tagId of options.tagIds) {
  //           await ContactTagModel.incrementContactCount(tagId);
  //         }
  //       }

  //       importedContacts.push(contact);
  //     } catch (error: any) {
  //       skippedContacts.push({
  //         phone_number: contactData.phone_number,
  //         error: error.message,
  //       });
  //     }
  //   }

  //   return {
  //     list,
  //     imported: importedContacts.length,
  //     skipped: skippedContacts.length,
  //     errors: parseResult.errors,
  //     skipped_contacts: skippedContacts,
  //   };
  // }

  /**
   * Get file preview before import
   */
  async getXLSXPreview(filePath: string, options: ImportPreviewOptions = {}, scope?: ImportAccountScope) {
    try {
      return await XLSXParserService.getValidatedPreview(filePath, options,
        scope ? parsed => assessContactImport(scope, parsed.contacts) : undefined);
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode || getDatabaseFailure(error)) throw error;
      throw new HTTP400Error({ message: error instanceof Error ? error.message : 'Unable to preview import file' });
    }
  }

  /**
   * Add tags to contact
   */
  async addTagsToContact(userId:string,contactId: string, tagIds: string[]) {
    console.log('Tag contact',tagIds)
    await ContactTagRelationModel.bulkAddTags(userId,contactId, tagIds);

    // Update tag counts
    for (const tagId of tagIds) {
      await ContactTagModel.incrementContactCount(tagId);
    }
  }

  /**
   * Remove tags from contact
   */
  async removeTagsFromContact(contactId: string, tagIds: string[]) {
    await ContactTagRelationModel.bulkRemoveTags(contactId, tagIds);

    // Update tag counts
    for (const tagId of tagIds) {
      await ContactTagModel.decrementContactCount(tagId);
    }
  }

  /**
   * Sync contact tags (replace all tags)
   */
  async syncContactTags(userId:string,contactId: string, tagIds: string[]) {
    // Get existing tags
    const existing = await ContactTagRelationModel.findByContact(contactId);
    const existingTagIds = existing.map((r) => r.tag_id);

    // Find tags to add and remove
    const toAdd = tagIds.filter((id) => !existingTagIds.includes(id));
    const toRemove = existingTagIds.filter((id) => !tagIds.includes(id));

    // Add new tags
    if (toAdd.length > 0) {
      await this.addTagsToContact(userId,contactId, toAdd);
    }

    // Remove old tags
    if (toRemove.length > 0) {
      await this.removeTagsFromContact(contactId, toRemove);
    }
  }

  /**
   * Mark contact as invalid
   */
  async markContactAsInvalid(contactId: string, reason: string, details?: string) {
    const contact = await ContactModel.markAsInvalid(contactId, reason);
    return presentContactFields(contact);
  }

  /**
   * Get contacts by filters (for campaign targeting)
   */
  async getContactsByFilters(userId: string, companyId: string, filters: any, phoneNumberId?: string) {
    if (!userId || !companyId) throw new HTTP400Error({ message: 'User and company context are required' });
    let query = ContactModel.findWithFilters(userId, filters, phoneNumberId).where('contacts.company_id', companyId);

    // Exclude invalid numbers by default
    if (filters.exclude_invalid !== false) {
      query = query.where({ is_valid: true });
    }

    if (filters.contactNumber && filters.contactNumber.length > 0) {
      query = query.whereRaw("regexp_replace(phone_number, '[^0-9]', '', 'g') = ANY(?)", [filters.contactNumber.map((value: string) => value.replace(/^\+/, ''))]);
    }

    // List, tag and attribute predicates are already applied by findWithFilters.

    return query;
  }

  /**
   * Tag Management
   */
  async createTag(userId: string, companyId: string, data: any) {
    const existing = await ContactTagModel.findByName(userId, data.name);
    if (existing) {
      throw new HTTP400Error({ message: 'Tag with this name already exists' });
    }
    console.log(`Creating tag for user ${userId} with data: ${JSON.stringify(data)}`);

    return await ContactTagModel.create({
      user_id: userId,
      company_id: companyId,
      name: data.name,
      color: data.color || '#3B82F6',
      description: data.description,
    });
  }

  async getTags(userId: string) {
    return ContactTagModel.findByUser(userId);
  }

  async updateTag(tagId: string, data: any) {
    return ContactTagModel.update(tagId, {
      name: data.name,
      color: data.color,
      description: data.description,
    });
  }

  async deleteTag(tagId: string) {
    // Remove all tag relations
    await ContactTagRelationModel.deleteByTagId(tagId);

    // Delete tag
    await ContactTagModel.delete(tagId);
  }

  /**
   * List Management
   */
  async getListsByPhoneNumber(userId: string, companyId: string, phoneNumberId: unknown) {
    if (!userId || !companyId) throw new HTTP400Error({ message: 'User and company context are required' });
    if (typeof phoneNumberId !== 'string' || phoneNumberId.length > 255 ||
        !(isUUID(phoneNumberId) || /^\d+$/.test(phoneNumberId))) {
      throw new HTTP400Error({ message: 'phone_number_id must be a sender UUID or Meta phone number ID' });
    }
    const phone = await PhoneNumberModel.findByPhoneNumberId(phoneNumberId);
    if (!phone || phone.deleted_at || phone.user_id !== userId || phone.company_id !== companyId) {
      throw new HTTP404Error({ message: 'Phone number not found in your account' });
    }
    return this.getLists(userId, companyId, phone.id);
  }

  async getLists(userId: string, companyId: string, phoneNumberId?: string) {
    if (!userId || !companyId) throw new HTTP400Error({ message: 'User and company context are required' });
    const lists = await ContactListModel.findByUserId(userId, companyId, phoneNumberId);
    if (!lists.length) return lists;
    const jobs = await ImportJobModel.latestForLists(userId, companyId, lists.map(list => list.id));
    const byList = new Map(jobs.map(job => [job.list_id, job]));
    return lists.map(list => ({ ...list, ...contactListImportSummary(list, byList.get(list.id)) }));
  }

  async getListById(listId: string) {
    const list = await ContactListModel.findById(listId);
    if (!list) {
      throw new HTTP404Error({ message: 'Contact list not found' });
    }
    return list;
  }

  async getListContacts(listId: string, filters: any = {}) {
    const page = parseInt(filters.page) || 1;
    const limit = parseInt(filters.limit) || 20;
    if (page < 1 || limit < 1) throw new HTTP400Error({ message: 'page and limit must be positive integers' });
    const result = await ContactListRelationModel.getContactsPage(listId, filters, page, limit);
    return { ...result, contacts: result.contacts.map(presentContactFields) };
  }

  async deleteList(listId: string) {
    // Remove all list relations
    await ContactListRelationModel.deleteByListId(listId);

    // Delete list
    await ContactListModel.delete(listId);
  }

  /**
   * Generate sample XLSX template for contacts import
   */
  async generateSampleTemplate(): Promise<Buffer> {
    const XLSX = require('xlsx');

    // Sample data to include in the template
    const sampleData = [
      {
        phone_number: '+919372597458',
        name: 'John Doe',
        email: 'john@example.com',
      },
      {
        phone_number: '+6581234567',
        name: 'Jane Smith',
        email: 'jane@example.com',
      },
      {
        phone_number: '+12025550123',
        name: 'Bob Johnson',
        email: 'bob@example.com',
      },
    ];

    // Create worksheet from sample data
    const worksheet = XLSX.utils.json_to_sheet(sampleData);

    // Set column widths
    worksheet['!cols'] = [
      { wch: 20 }, // phone_number
      { wch: 25 }, // name
      { wch: 30 }, // email
    ];

    // Create workbook
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Contacts');

    // Generate buffer
    const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
    return buffer;
  }

  async getContactsByUserId(userId: string) {
    return (await ContactModel.findByUserId(userId)).map(presentContactFields);
  }

  async findContactByPhone(userId: string, phoneNumber: string, countryCode?: string, phoneNumberId?: string, companyId?: string) {
    const contact = await ContactModel.findOwnedByPhone(userId, phoneNumber, phoneNumberId, companyId, countryCode);
    return contact ? presentContactFields(contact) : contact;
  }

  async userAssignedContact(contactId: string, assigned_to: string) {
    const contact = await ContactModel.findById(contactId);

    let assignedTo = contact.assigned_to || [];

    if (typeof assignedTo === 'string') {
      assignedTo = JSON.parse(assignedTo);
    }

    const updatedAssignedTo = [...new Set([...assignedTo, assigned_to])];

    return await db('contacts')
      .where('id', contactId)
      .update({
        assigned_to: updatedAssignedTo
      });
  }
}

export default new ContactService();
