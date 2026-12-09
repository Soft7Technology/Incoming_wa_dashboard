import HTTP400Error from '@surefy/exceptions/HTTP400Error';
import db from '@surefy/database';
import phones from '../../models/phoneNumber.model';
import { automationTemplateFields, renderAutomationTemplate } from '../../utils/automationTemplate';
import { templateReplyPrefix } from './templateButtonRouting';

export const isWhatsAppTemplateKey = (key: unknown) =>
  key === 'whatsApp-template' || key === '@whatsapp/send-template-message';

export function resolveTemplateVariables(input: any = {}, variables: any = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Template variables must be an object');
  return Object.fromEntries(Object.entries(input).map(([key, value]) => {
    if (!['string', 'number', 'boolean'].includes(typeof value)) throw new Error(`Invalid template variable: ${key}`);
    const resolved = typeof value === 'string' ? value.replace(/{{\s*([\w.]+)\s*}}/g, (_match, path) => {
      let found = variables;
      for (const segment of path.split('.')) {
        if (['__proto__', 'prototype', 'constructor'].includes(segment) || !found || !Object.prototype.hasOwnProperty.call(found, segment))
          throw new Error(`Missing chatbot variable: ${path}`);
        found = found[segment];
      }
      if (!['string', 'number', 'boolean'].includes(typeof found)) throw new Error(`Invalid chatbot variable: ${path}`);
      return String(found);
    }) : value;
    return [key, resolved];
  }));
}

export async function approvedChatbotTemplates(ownerId: string, companyId: string, phoneId: unknown) {
  if (typeof phoneId !== 'string' || !phoneId.trim()) throw new HTTP400Error({ message: 'phone_number_id is required' });
  const phone = await phones.findByPhoneNumberId(phoneId);
  if (!phone || phone.user_id !== ownerId || phone.company_id !== companyId || phone.deleted_at)
    throw new HTTP400Error({ message: 'WhatsApp number not found in this account' });
  const templates = await db('templates').where({ company_id: companyId, waba_id: phone.waba_id, status: 'APPROVED' })
    .whereNull('deleted_at').orderBy('name').select('id', 'name', 'language', 'category', 'components');
  return templates.map(template => {
    try { return { ...template, supported: true, variables: automationTemplateFields(template),
      quick_reply_buttons: (template.components.find((part: any) => String(part.type).toUpperCase() === 'BUTTONS')?.buttons || [])
        .map((button: any, index: number) => ({ id: `qr_${index}`, index, title: button.text, type: button.type }))
        .filter((button: any) => String(button.type).toUpperCase() === 'QUICK_REPLY') }; }
    catch (error) { return { ...template, supported: false, variables: [], reason: (error as Error).message }; }
  });
}

export async function prepareChatbotTemplate(phone: any, templateId: unknown, variables: unknown, buttonPayloads: unknown = {}) {
  if (typeof templateId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(templateId))
    throw new Error('Select an approved template_id');
  const record = await db('templates').where({ id: templateId, company_id: phone.company_id, waba_id: phone.waba_id, status: 'APPROVED' })
    .whereNull('deleted_at').first();
  if (!record) throw new Error('Template is not approved for this WhatsApp number');
  const template = renderAutomationTemplate(record, variables);
  if (!buttonPayloads || typeof buttonPayloads !== 'object' || Array.isArray(buttonPayloads)) throw new Error('Invalid template button payloads');
  const buttons = record.components.find((part: any) => String(part.type).toUpperCase() === 'BUTTONS')?.buttons || [];
  for (const [index, payload] of Object.entries(buttonPayloads)) {
    if (!/^[0-9]$/.test(index) || String(buttons[Number(index)]?.type).toUpperCase() !== 'QUICK_REPLY' ||
        typeof payload !== 'string' || !payload.length || payload.length > 128) throw new Error('Template button is not an approved quick reply');
    template.components.push({ type: 'button', sub_type: 'quick_reply', index,
      parameters: [{ type: 'payload', payload }] });
  }
  if (Object.keys(buttonPayloads).length) {
    // Unconnected quick replies must not accidentally restart a keyword flow.
    buttons.forEach((button: any, index: number) => {
      if (String(button.type).toUpperCase() === 'QUICK_REPLY' && !Object.prototype.hasOwnProperty.call(buttonPayloads, String(index))) {
        template.components.push({ type: 'button', sub_type: 'quick_reply', index: String(index),
          parameters: [{ type: 'payload', payload: `${templateReplyPrefix}unconnected` }] });
      }
    });
  }
  return { record, template };
}
