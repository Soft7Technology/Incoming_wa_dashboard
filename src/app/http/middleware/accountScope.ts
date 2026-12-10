import { Response, NextFunction } from 'express';
import { JWTAuthRequest } from '@surefy/middleware/jwtAuth.middleware';
import HTTP403Error from '@surefy/exceptions/HTTP403Error';
import HTTP404Error from '@surefy/exceptions/HTTP404Error';
import db from '@surefy/database';
import phoneNumberModel from '../../models/phoneNumber.model';
import { assignmentIds, validateAssignments } from '../../services/contactAssignment.service';
import contactModel from '../../models/contact.model';
import HTTP400Error from '@surefy/exceptions/HTTP400Error';

export function accountScope(req: JWTAuthRequest, _res: Response, next: NextFunction) {
  if (!req.companyId || !(req.ownerId ?? req.userId)) {
    return next(new HTTP403Error({ message: 'User and company context are required' }));
  }
  next();
}

export function ownedResource(table: 'contacts' | 'waba_accounts' | 'phone_numbers' | 'contact_lists' | 'contact_tags' | 'import_jobs', param: string) {
  return async (req: JWTAuthRequest, _res: Response, next: NextFunction) => {
    try {
      const ownerId = req.ownerId ?? req.userId;
      if (!ownerId || !req.companyId) throw new HTTP403Error({ message: 'User and company context are required' });
      const query = db(table).where({ id: req.params[param], user_id: ownerId, company_id: req.companyId }).whereNull('deleted_at');
      if (table === 'contacts' && req.userId !== ownerId) {
        query.whereRaw('assigned_to @> ARRAY[?]::uuid[]', [req.userId]);
      }
      if (!await query.first()) throw new HTTP404Error({ message: 'Resource not found in your account' });
      next();
    } catch (error) { next(error); }
  };
}

export async function ownedPhone(req: JWTAuthRequest, _res: Response, next: NextFunction) {
  try {
    const id = req.params.phoneNumberId ?? req.body?.phone_number_id;
    if (!id) return next();
    const phone = await phoneNumberModel.findByPhoneNumberId(id);
    if (!req.companyId || !(req.ownerId ?? req.userId) || !phone ||
        phone.user_id !== (req.ownerId ?? req.userId) || phone.company_id !== req.companyId) {
      throw new HTTP404Error({ message: 'Phone number not found in your account' });
    }
    // Contacts store the internal UUID, not the external Meta ID.
    if (req.body?.phone_number_id) req.body.phone_number_id = phone.id;
    next();
  } catch (error) { next(error); }
}

export async function accountAssignments(req: JWTAuthRequest, _res: Response, next: NextFunction) {
  try {
    const assigned = req.body?.assigned_to;
    if (assigned === undefined) return next();
    const ownerId = req.ownerId ?? req.userId;
    if (req.userId !== ownerId) throw new HTTP403Error({ message: 'Only the account owner can change contact assignments' });
    const ids = assignmentIds(assigned);
    await validateAssignments(ownerId!, req.companyId!, ids);
    // Preserve scalar input for the additive /assigned endpoint; contact edits
    // always store a flat UUID array.
    if (!req.params.contactId) req.body.assigned_to = ids;
    next();
  } catch (error) { next(error); }
}

/** Recheck assignment when opening/sending a conversation, including after reassignment. */
export async function assignedConversation(req: JWTAuthRequest, _res: Response, next: NextFunction) {
  try {
    const ownerId = req.ownerId ?? req.userId;
    const input = req.method === 'GET' ? req.query : req.body;
    const number = req.method === 'GET' ? input.leadNumber : input.to;
    if (typeof input.phone_number_id !== 'string' || !input.phone_number_id.trim() ||
        typeof number !== 'string' || !number.trim()) {
      throw new HTTP400Error({ message: 'phone_number_id and customer phone number are required' });
    }
    const phone = await phoneNumberModel.findByPhoneNumberId(input.phone_number_id);
    if (!ownerId || !req.companyId || !phone || phone.user_id !== ownerId || phone.company_id !== req.companyId) {
      throw new HTTP404Error({ message: 'Phone number not found in your account' });
    }
    if (req.userId !== ownerId) {
      const contact = await contactModel.findOwnedByPhone(ownerId, number, phone.id, req.companyId, input.country_code);
      if (!contact || !Array.isArray(contact.assigned_to) || !contact.assigned_to.includes(req.userId)) {
        throw new HTTP404Error({ message: 'Conversation is not assigned to you' });
      }
    }
    next();
  } catch (error) { next(error); }
}
