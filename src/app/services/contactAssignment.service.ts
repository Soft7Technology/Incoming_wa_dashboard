import { Knex } from 'knex';
import db from '@surefy/database';
import HTTP400Error from '@surefy/exceptions/HTTP400Error';
import HTTP403Error from '@surefy/exceptions/HTTP403Error';
import HTTP404Error from '@surefy/exceptions/HTTP404Error';

export function assignmentIds(value: unknown): string[] {
  const values = value === null ? [] : Array.isArray(value) ? value : [value];
  if (values.some(id => typeof id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id.trim()))) {
    throw new HTTP400Error({ message: 'assigned_to must be a user UUID, an array of user UUIDs, or null' });
  }
  return [...new Set((values as string[]).map(id => id.trim().toLowerCase()))];
}

// Return users.id for assignment, never the invitation's ID. The email fallback
// supports invitations accepted before user_team.user_id was populated.
export function assignableMembers(ownerId: string, companyId: string, connection: any = db) {
  return connection('users as u').join('user_team as t', function (this: Knex.JoinClause) {
    this.on('t.user_id', '=', 'u.id').orOn(function (this: Knex.JoinClause) {
      this.onNull('t.user_id').andOn('t.email', '=', 'u.email');
    });
  }).where({ 'u.company_id': companyId, 't.company_id': companyId,
    't.invite_sent_by': ownerId, 't.invite_status': 'accepted', 'u.status': 'active' })
    .whereNull('u.deleted_at')
    .distinct('u.id', 'u.name', 'u.email', 'u.role');
}

export async function validateAssignments(ownerId: string, companyId: string, ids: string[], connection: any = db) {
  if (!ownerId || !companyId) throw new HTTP403Error({ message: 'User and company context are required' });
  const members = ids.filter(id => id !== ownerId);
  if (!members.length) return;
  const found = await assignableMembers(ownerId, companyId, connection).whereIn('u.id', members);
  if (members.some(id => !found.some((member: { id: string }) => member.id === id))) {
    throw new HTTP403Error({ message: 'Contact assignee must be an active accepted member of your team; use the member user ID' });
  }
}

export async function saveContactAssignment(ownerId: string, companyId: string, contactId: string, value: unknown) {
  const ids = assignmentIds(value);
  return db.transaction(async trx => {
    const contact = await trx('contacts').where({ id: contactId, user_id: ownerId, company_id: companyId })
      .whereNull('deleted_at').forUpdate().first();
    if (!contact) throw new HTTP404Error({ message: 'Contact not found in your account' });
    await validateAssignments(ownerId, companyId, ids, trx);
    // Keep the legacy single-ID operation additive. Arrays are the full desired
    // selection, including [] for unassigning. Lock prevents lost concurrent adds.
    const assignedTo = typeof value === 'string'
      ? [...new Set([...(contact.assigned_to || []), ...ids])]
      : ids;
    const [updated] = await trx('contacts').where({ id: contact.id })
      .update({ assigned_to: assignedTo, updated_at: trx.fn.now() })
      .returning(['id', 'user_id', 'company_id', 'phone_number_id', 'assigned_to']);
    return updated;
  });
}

export function withAssignedInboxPermissions(permissions: string[], hasAssignedContacts: boolean): string[] {
  if (!hasAssignedContacts) return permissions;
  const result = [...permissions];
  if (!result.includes('contact') && !result.includes('contacts')) result.push('contact');
  if (!result.includes('inbox')) result.push('inbox');
  return result;
}
