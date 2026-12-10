import { assignableMembers } from '../../services/contactAssignment.service';
import { addTagsToContacts } from '../../services/contactBulkTags.service';
import { Request, Response } from 'express';
import { successResponse, tryCatchAsync } from '@surefy/utils/Controller';
import { HttpStatusCode } from '@surefy/utils/HttpStatusCode';
import ContactService from '@surefy/console/services/contact.service';
import { AuthRequest } from '@surefy/middleware/auth.middleware';
import { JWTAuthRequest } from '@surefy/middleware/jwtAuth.middleware';
import HTTP400Error from '@surefy/exceptions/HTTP400Error';
import * as path from 'path';
import * as fs from 'fs';
import userPlansModel from '../../models/userPlans.model';
import activityLogsModel from '../../models/activityLogs.model';
import userTeamModel from '../../models/team.model';
import db from '@surefy/database';
import { companyReadScope } from '../../utils/platformOrganization';
import { contactImportSource } from '../../utils/contactSource';

class ContactController {
  /** Apply existing tags to a batch of contacts in the authenticated account. */
  addBulkTags = tryCatchAsync(async (req: JWTAuthRequest, res: Response) => {
    const result = await addTagsToContacts(
      req.ownerId ?? req.userId,
      req.companyId,
      req.userId,
      req.body?.contact_ids,
      req.body?.tag_ids,
    );
    return successResponse(req, res, 'Tags added to contacts successfully', result);
  });

  /**
   * POST /v1/contacts
   * Create new contact
   */
  createContact = tryCatchAsync(async (req: JWTAuthRequest, res: Response) => {
    const { phone_number, phone_number_id, name, email, attributes, custom_fields, notes, tag_ids, status, country_code } = req.body;

    if (!phone_number) {
      throw new HTTP400Error({ message: 'Phone number is required' });
    }

    // Write under the owner's account so the contact belongs to Aakanksha's data
    const effectiveUserId = req.ownerId ?? req.userId!;

    const contact = await ContactService.createContact(effectiveUserId, req.companyId!, {
      phone_number,
      phone_number_id,
      name,
      email,
      attributes,
      custom_fields,
      notes,
      tag_ids,
      status,
      country_code
    });

    await activityLogsModel.create({
      company_id: req.companyId!,
      user_id: effectiveUserId,
      action: 'CREATE',
      entity_type: 'CONTACT',
      entity_id: contact?.id,
      read: false,
      description: `Created contact ${contact?.name || contact?.phone_number}`,
      new_data: {
        id: contact?.id,
        name: contact?.name,
        phone_number: contact?.phone_number,
        email: contact?.email,
        status: contact?.status,
        tags_count: contact?.tag_ids?.length || 0
      },
      ip_address: (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '',
      user_agent: req.headers['user-agent'] || '',
      request_method: req.method,
      api_endpoint: req.originalUrl,
      status: 'SUCCESS'
    });



    return successResponse(req, res, 'Contact created successfully', contact, HttpStatusCode.CREATED);
  });

  /**
   * GET /v1/contacts
   * Get all contacts with filters
   */
  getAllContacts = tryCatchAsync(async (req: JWTAuthRequest, res: Response) => {
    return this.retrieveContacts(req, res, true);
  });

  getContacts = tryCatchAsync(async (req: JWTAuthRequest, res: Response) => {
    return this.retrieveContacts(req, res);
  });

  private async retrieveContacts(req: JWTAuthRequest, res: Response, unpaginated = false) {
    const phoneNumberId = req.query.phone_number_id;
    if (unpaginated && !phoneNumberId) {
      throw new HTTP400Error({ message: 'phone_number_id is required' });
    }
    if (phoneNumberId !== undefined && (typeof phoneNumberId !== 'string' || !phoneNumberId.trim())) {
      throw new HTTP400Error({ message: 'phone_number_id must be a non-empty string' });
    }
    const effectiveUserId = req.ownerId ?? req.userId!;

    // Team members must only see contacts assigned to them.
    // Permission flags control what actions they can perform, not what data they see.
    const isTeamMember = req.userId !== (req.ownerId ?? req.userId);

    const filters = {
      unpaginated,
      opt_in_status: req.query.opt_in_status,
      is_opted_out: req.query.is_opted_out ?? (unpaginated ? false : undefined),
      is_valid: req.query.is_valid,
      country_code: req.query.country_code,
      status: req.query.status,
      assigned_to: req.query.assigned_to,
      read_status: req.query.read_status,
      search: req.query.search,
      tag_ids: req.query.tag_ids ? String(req.query.tag_ids).split(',') : undefined,
      list_ids: req.query.list_ids ? String(req.query.list_ids).split(',') : undefined,
      page: req.query.page,
      limit: req.query.limit,
      sortBy: req.query.sortBy ? String(req.query.sortBy) : undefined,
      sortOrder: req.query.sortOrder ? String(req.query.sortOrder) : undefined,
      // Always filter to only assigned contacts for team members
      onlyAssignedToUserId: isTeamMember ? req.userId : undefined
    };

    const companyScope = req.userRole === 'superadmin' && effectiveUserId === req.userId
      ? await companyReadScope(db, { id: req.userId!, role: req.userRole, company_id: req.companyId })
      : req.companyId;
    const contacts = await ContactService.getContacts(effectiveUserId, filters, phoneNumberId as string | undefined, companyScope);
    return successResponse(req, res, 'Contacts retrieved successfully', contacts);
  }


  /**
   * GET /v1/contacts
   * Get all contacts with filters
   */
  getContactByPhoneNumberId = tryCatchAsync(async (req: JWTAuthRequest, res: Response) => {
    const effectiveUserId = req.ownerId ?? req.userId!;

    // Team members must only see contacts assigned to them.
    // Permission flags control what actions they can perform, not what data they see.
    const isTeamMember = req.userId !== (req.ownerId ?? req.userId);
    const { phoneNumberId } = req.params

    const filters = {
      opt_in_status: req.query.opt_in_status,
      is_opted_out: req.query.is_opted_out,
      is_valid: req.query.is_valid,
      country_code: req.query.country_code,
      status: req.query.status,
      assigned_to: req.query.assigned_to,
      read_status: req.query.read_status,
      search: req.query.search,
      tag_ids: req.query.tag_ids ? String(req.query.tag_ids).split(',') : undefined,
      list_ids: req.query.list_ids ? String(req.query.list_ids).split(',') : undefined,
      page: req.query.page,
      limit: req.query.limit,
      sortBy: req.query.sortBy ? String(req.query.sortBy) : undefined,
      sortOrder: req.query.sortOrder ? String(req.query.sortOrder) : undefined,
      // Always filter to only assigned contacts for team members
      onlyAssignedToUserId: isTeamMember ? req.userId : undefined
    };

    const companyScope = req.userRole === 'superadmin' && effectiveUserId === req.userId
      ? await companyReadScope(db, { id: req.userId!, role: req.userRole, company_id: req.companyId })
      : req.companyId;
    const contacts = await ContactService.getContacts(effectiveUserId, filters, phoneNumberId, companyScope);
    return successResponse(req, res, 'Contacts retrieved successfully', contacts);
  });

  /**
   * GET /v1/contacts/:id
   * Get contact by ID
   */
  getContactById = tryCatchAsync(async (req: JWTAuthRequest, res: Response) => {
    const { id } = req.params;
    const contact = await ContactService.getContactById(id);

    // Enforce that a team member without general contact permission can only view contacts assigned to them
    const isTeamMember = req.userId !== (req.ownerId ?? req.userId);
    if (isTeamMember) {
      const teamRow = await db('user_team')
        .where({ email: req.email, invite_status: 'accepted' })
        .first();

      let hasContactPermission = false;
      if (teamRow && teamRow.permission) {
        const perm = teamRow.permission;
        let teamPermissions: string[] = [];
        if (Array.isArray(perm)) {
          teamPermissions = perm.map((p: string) => p.toLowerCase());
        } else if (Array.isArray(perm?.nav)) {
          teamPermissions = perm.nav.map((p: string) => p.toLowerCase());
        }
        hasContactPermission = teamPermissions.includes('contact') || teamPermissions.includes('contacts');
      }

      if (!hasContactPermission) {
        const assignedTo = contact.assigned_to || [];
        const isAssigned = Array.isArray(assignedTo)
          ? assignedTo.includes(req.userId)
          : (typeof assignedTo === 'string' && JSON.parse(assignedTo).includes(req.userId));

        if (!isAssigned) {
          throw new HTTP400Error({ message: 'Access denied: Contact is not assigned to you' });
        }
      }
    }

    return successResponse(req, res, 'Contact retrieved successfully', contact);
  });

  /**
   * PUT /v1/contacts/:id
   * Update contact
   */
  updateContact = tryCatchAsync(async (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const { name, email, attributes, custom_fields, notes, tag_ids, assigned_to, status,
      phone_number, phone_number_id, country_code, is_opted_out } = req.body;

    const contact = await ContactService.updateContact(req.ownerId ?? req.userId!,id, {
      name,
      email,
      attributes,
      notes,
      tag_ids,
      assigned_to,
      status,
      custom_fields,
      phone_number,
      phone_number_id,
      country_code,
      is_opted_out
    });

    return successResponse(req, res, 'Contact updated successfully', contact);
  });

  /**
   * DELETE /v1/contacts/:id
   * Delete contact
   */
  deleteContact = tryCatchAsync(async (req: Request, res: Response) => {
    const { id } = req.params;
    await ContactService.deleteContact(id);
    return successResponse(req, res, 'Contact deleted successfully');
  });

  /**
   * DELETE /v1/contacts
   * Bulk delete contacts
   */
  bulkDeleteContacts = tryCatchAsync(async (req: JWTAuthRequest, res: Response) => {
    const { ids } = req.body;

    if (!ids || !Array.isArray(ids) || ids.length === 0) {
      throw new HTTP400Error({ message: 'An array of contact ids (ids) is required' });
    }

    const effectiveUserId = req.ownerId ?? req.userId!;

    const deletedCount = await ContactService.bulkDeleteContacts(req.companyId!, ids, effectiveUserId, req.userId !== effectiveUserId ? req.userId : undefined);

    await activityLogsModel.create({
      company_id: req.companyId!,
      user_id: effectiveUserId,
      action: 'DELETE',
      entity_type: 'CONTACT',
      read: false,
      description: `Bulk deleted ${deletedCount} contact(s)`,
      ip_address: (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '',
      user_agent: req.headers['user-agent'] || '',
      request_method: req.method,
      api_endpoint: req.originalUrl,
      status: 'SUCCESS'
    });

    return successResponse(req, res, `${deletedCount} contact(s) deleted successfully`, { deletedCount });
  });

  /**
   * POST /v1/admin/contacts/import/preview
   * Preview XLSX file before import
   */
  previewImport = tryCatchAsync(async (req: JWTAuthRequest, res: Response) => {
    const file = req.file;

    if (!file) {
      throw new HTTP400Error({ message: 'XLSX file is required' });
    }

    try {
      const { phone_column, name_column, email_column, country_code } = req.body || {};
      const preview = await ContactService.getXLSXPreview(file.path, {
        phone_column, name_column, email_column, country_code,
      }, { userId: req.ownerId ?? req.userId!, companyId: req.companyId!, phoneNumberId: req.body?.phone_number_id });
      return successResponse(req, res, 'File preview generated successfully', preview);
    } finally {
      // Preview uploads are temporary, including when validation fails.
      await fs.promises.unlink(file.path).catch(error => {
        if (error.code !== 'ENOENT') console.error('Unable to remove import preview file:', error.message);
      });
    }
  });


  /**
   * POST /v1/admin/contacts/import
   * Queue contact import from XLSX (async processing)
   */

  importContacts = tryCatchAsync(async (req: JWTAuthRequest, res: Response) => {
    const file = req.file;
    const { list_name, phone_column, phone_number_id, name_column, email_column, tag_ids, country_code } = req.body;
    const source = contactImportSource(req.body.source);

    console.log("Request file", req.body)



    if (!phone_number_id) {
      throw new HTTP400Error({ message: 'Phone Number Id is required' });
    }

    if (!file) {
      throw new HTTP400Error({ message: 'XLSX file is required' });
    }

    if (!list_name) {
      throw new HTTP400Error({ message: 'List name is required' });
    }

    const effectiveUserId = req.ownerId ?? req.userId!;

    const uploadDir = path.join(
      process.cwd(),
      'uploads',
      'contacts',
      effectiveUserId
    );

    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }

    const fileName = `${Date.now()}_${file.originalname}`;
    const filePath = path.join(uploadDir, fileName);

    fs.copyFileSync(file.path, filePath);
    fs.unlinkSync(file.path);

    const importJob = await ContactService.queueContactImport(effectiveUserId, req.companyId!, phone_number_id, country_code || '', filePath, list_name, {
      phoneColumn: phone_column,
      nameColumn: name_column,
      emailColumn: email_column,
      source,
      tagIds: tag_ids ? tag_ids.split(',') : undefined,
    }).catch(async error => {
      // Keep files belonging to failed queue jobs for retry; quota failures created no job.
      if (error.details?.feature === 'Contact') await fs.promises.unlink(filePath).catch(() => undefined);
      throw error;
    });

    return successResponse(
      req,
      res,
      'Contact import queued. Check the job status for progress and results.',
      {
        job_id: importJob.id,
        status: importJob.status,
        total_rows: importJob.total_rows,
        progress_percentage: importJob.progress_percentage,
        status_url: `/v1/admin/contacts/import/${importJob.id}/status`,
        poll_after_ms: 2000,
      },
      HttpStatusCode.ACCEPTED
    );
  });

  /**
   * GET /v1/admin/contacts/import/:jobId/status
   * Get import job status and progress
   */
  getImportStatus = tryCatchAsync(async (req: AuthRequest, res: Response) => {
    const { jobId } = req.params;

    const status = await ContactService.getImportJobStatus(jobId, { userId: req.ownerId ?? req.userId!, companyId: req.companyId! });
    res.setHeader('Cache-Control', 'no-store');

    return successResponse(req, res, 'Import job status retrieved successfully', status);
  });

  /**
   * GET /v1/contacts/import/jobs
   * Get all import jobs for company
   */
  getImportJobs = tryCatchAsync(async (req: AuthRequest, res: Response) => {
    const filters = {
      status: req.query.status,
      job_type: req.query.job_type,
      user_id: req.ownerId ?? req.userId!,
    };

    const jobs = await ContactService.getImportJobs(req.companyId!, filters);
    return successResponse(req, res, 'Import jobs retrieved successfully', jobs);
  });

  /**
   * POST /v1/contacts/:id/tags
   * Add tags to contact
   */
  addTags = tryCatchAsync(async (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const { tag_ids } = req.body;

    if (!tag_ids || !Array.isArray(tag_ids)) {
      throw new HTTP400Error({ message: 'tag_ids array is required' });
    }

    await ContactService.addTagsToContact(req.ownerId ?? req.userId!,id, tag_ids);
    return successResponse(req, res, 'Tags added successfully');
  });

  /**
   * DELETE /v1/contacts/:id/tags
   * Remove tags from contact
   */
  removeTags = tryCatchAsync(async (req: Request, res: Response) => {
    const { id } = req.params;
    const { tag_ids } = req.body;

    if (!tag_ids || !Array.isArray(tag_ids)) {
      throw new HTTP400Error({ message: 'tag_ids array is required' });
    }

    await ContactService.removeTagsFromContact(id, tag_ids);
    return successResponse(req, res, 'Tags removed successfully');
  });

  /**
   * POST /v1/contacts/tags
   * Create new tag
   */
  createTag = tryCatchAsync(async (req: JWTAuthRequest, res: Response) => {
    const { name, color, description } = req.body;

    if (!name) {
      throw new HTTP400Error({ message: 'Tag name is required' });
    }

    const effectiveUserId = req.ownerId ?? req.userId!;
    const tag = await ContactService.createTag(effectiveUserId, req.companyId!, { name, color, description });
    console.log("Tag", tag)
    await activityLogsModel.create({
      company_id: req.companyId,
      user_id: effectiveUserId,
      action: 'TAG_ADD',
      entity_type: 'TAGS',
      entity_id: tag.id,
      read: false,
      description: `Added tag(s) to ${tag.name}`,
      ip_address: (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '',
      user_agent: req.headers['user-agent'] || '',
      request_method: req.method,
      api_endpoint: req.originalUrl,
      status: 'SUCCESS'
    });
    return successResponse(req, res, 'Tag created successfully', tag, HttpStatusCode.CREATED);
  });

  /**
   * GET /v1/contacts/tags
   * Get all tags
   */
  getTags = tryCatchAsync(async (req: AuthRequest, res: Response) => {
    const effectiveUserId = req.ownerId ?? req.userId!;
    const tags = await ContactService.getTags(effectiveUserId);
    return successResponse(req, res, 'Tags retrieved successfully', tags);
  });

  /**
   * PUT /v1/contacts/tags/:id
   * Update tag
   */
  updateTag = tryCatchAsync(async (req: Request, res: Response) => {
    const { id } = req.params;
    const { name, color, description } = req.body;

    const tag = await ContactService.updateTag(id, { name, color, description });
    return successResponse(req, res, 'Tag updated successfully', tag);
  });

  /**
   * DELETE /v1/contacts/tags/:id
   * Delete tag
   */
  deleteTag = tryCatchAsync(async (req: Request, res: Response) => {
    const { id } = req.params;
    await ContactService.deleteTag(id);
    return successResponse(req, res, 'Tag deleted successfully');
  });

  /**
   * GET /v1/admin/contacts/lists
   * Get all contact lists
   */
  getLists = tryCatchAsync(async (req: AuthRequest, res: Response) => {
    const effectiveUserId = req.ownerId ?? req.userId!;
    const lists = await ContactService.getLists(effectiveUserId, req.companyId!);
    return successResponse(req, res, 'Lists retrieved successfully', lists);
  });

  getListsByPhoneNumber = tryCatchAsync(async (req: AuthRequest, res: Response) => {
    const lists = await ContactService.getListsByPhoneNumber(
      req.ownerId ?? req.userId!, req.companyId!, req.params.phoneNumberId);
    return successResponse(req, res, 'Lists retrieved successfully', lists);
  });

  /**
   * GET /v1/contacts/lists/:id
   * Get list by ID
   */
  getListById = tryCatchAsync(async (req: Request, res: Response) => {
    const { id } = req.params;
    const list = await ContactService.getListById(id);
    return successResponse(req, res, 'List retrieved successfully', list);
  });

  /**
   * GET /v1/contacts/lists/:id/contacts
   * Get contacts in a list
   */
  getListContacts = tryCatchAsync(async (req: JWTAuthRequest, res: Response) => {
    const { id } = req.params;
    const filters = {
      user_id: req.ownerId ?? req.userId!,
      company_id: req.companyId!,
      assigned_user_id: req.userId !== (req.ownerId ?? req.userId) ? req.userId : undefined,
      is_valid: req.query.is_valid,
      page: req.query.page,
      limit: req.query.limit,
    };

    const result = await ContactService.getListContacts(id, filters);
    return successResponse(req, res, 'List contacts retrieved successfully', result);
  });

  /**
   * DELETE /v1/contacts/lists/:id
   * Delete list
   */
  deleteList = tryCatchAsync(async (req: Request, res: Response) => {
    const { id } = req.params;
    await ContactService.deleteList(id);
    return successResponse(req, res, 'List deleted successfully');
  });

  /**
   * GET /v1/contacts/import/sample
   * Download sample import template
   */
  downloadSampleTemplate = tryCatchAsync(async (req: Request, res: Response) => {
    const buffer = await ContactService.generateSampleTemplate();

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename=contacts_import_sample.xlsx');
    res.send(buffer);
  });

  /**
   * GET /v1/contacts/user/:userId
   * Get contacts created by a specific user
    */
  getUsersContacts = tryCatchAsync(async (req: JWTAuthRequest, res: Response) => {
    const ownerId = req.ownerId ?? req.userId!;
    if (req.params.userId !== ownerId && req.params.userId !== req.userId) {
      throw new HTTP400Error({ message: 'Cannot fetch another account contacts' });
    }
    const companyScope = req.userRole === 'superadmin' && ownerId === req.userId
      ? await companyReadScope(db, { id: req.userId!, role: req.userRole, company_id: req.companyId })
      : req.companyId;
    const result = await ContactService.getContacts(ownerId, {
      page: req.query.page,
      limit: req.query.limit,
      onlyAssignedToUserId: req.userId !== ownerId ? req.userId : undefined,
    }, undefined, companyScope);
    return successResponse(req, res, 'User contacts retrieved successfully', result);
  });

  /**
   * PATCH /v1/contacts/assign
   * Assign a contact (looked up by phone) to a team member
   */
  assignContact = tryCatchAsync(async (req: AuthRequest, res: Response) => {
    const { phone_number, country_code, phone_number_id, assigned_to } = req.body;

    if (!phone_number || !assigned_to) {
      throw new HTTP400Error({ message: 'phone_number and assigned_to are required' });
    }


    // Find contact by phone for this user
    const effectiveUserId = req.ownerId ?? req.userId!;
    const contact = await ContactService.findContactByPhone(effectiveUserId, phone_number, country_code, phone_number_id, req.companyId);
    if (!contact) {
      return res.status(404).json({ success: false, message: 'Contact not found for this phone number' });
    }

    const updated = await ContactService.userAssignedContact(contact.id, assigned_to, effectiveUserId, req.companyId!);

    return successResponse(req, res, 'Contact assigned successfully', updated);
  });

  /**
   * GET /v1/contacts/team/accepted
   * Return team members whose invite_status = 'accepted' — returns real users.id
   */
  getAcceptedTeamMembers = tryCatchAsync(async (req: AuthRequest, res: Response) => {
    const members = await assignableMembers((req.ownerId ?? req.userId)!, req.companyId!);
    return successResponse(req, res, 'Accepted team members retrieved', members);
  });

  /**
   * User Assigned Contact
   */
  assignedContactToUser = tryCatchAsync(async (req: AuthRequest, res: Response) => {
    const { assigned_to } = req.body
    const { contactId } = req.params

    const userAssignedContact = await ContactService.userAssignedContact(contactId, assigned_to, (req.ownerId ?? req.userId)!, req.companyId!)
    successResponse(req, res, `User assigned ${contactId}`, userAssignedContact, HttpStatusCode.OK)
  })
}

export default new ContactController();
