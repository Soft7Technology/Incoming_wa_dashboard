import { findContactFieldKey, parseContactCustomFields, usesContactAttributesOnly } from './contactCustomFields';

/** Imported phone-number placeholders are not a person's name. */
export function campaignContactName(contact: any): unknown {
  const isPhone = (value: unknown) => typeof value === 'string' &&
    /^[+\d\s().-]+$/.test(value.trim()) && /\d/.test(value);
  if (contact.name != null && contact.name !== '' && !isPhone(contact.name)) return contact.name;
  const containers = usesContactAttributesOnly(contact) ? ['attributes'] : ['attributes', 'custom_fields'];
  for (const key of containers) {
    const fields = parseContactCustomFields(contact[key] ?? {}, `Contact ${contact.id ?? '(preview)'} ${key}`)!;
    for (const alias of ['fullName', 'name', 'Contact Name']) {
      const matched = findContactFieldKey(fields, alias);
      const value = matched === undefined ? undefined : fields[matched];
      if (typeof value === 'string' && value.trim() && !isPhone(value)) return value.trim();
    }
  }
  return isPhone(contact.name) ? null : contact.name;
}
