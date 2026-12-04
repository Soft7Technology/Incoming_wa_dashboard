import HTTP400Error from '@surefy/exceptions/HTTP400Error';

export function parseContactCustomFields(value: unknown, fieldName: string): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;

  let parsed = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new HTTP400Error({ message: `${fieldName} must be valid JSON` });
    }
  }

  if (parsed === null || Array.isArray(parsed) || typeof parsed !== 'object') {
    throw new HTTP400Error({ message: `${fieldName} must be a JSON object` });
  }

  return parsed as Record<string, unknown>;
}

/** Keep display spelling, but treat capitalization/outer whitespace as the same key. */
export function contactFieldKey(key: string): string {
  return key.trim().toLowerCase();
}

// This account has migrated to attributes-only storage. Other tenants retain
// their existing compatibility columns until they explicitly migrate.
export const ATTRIBUTES_ONLY_ACCOUNT = {
  userId: 'b673e9ea-51ad-4b44-887f-8ae9abec078e',
  companyId: '290a584d-2ec0-4846-bdeb-a2d93670fa5e',
};

export function usesContactAttributesOnly(contact: any): boolean {
  return contact?.user_id === ATTRIBUTES_ONLY_ACCOUNT.userId &&
    contact?.company_id === ATTRIBUTES_ONLY_ACCOUNT.companyId;
}

export function contactAttributeIdentity(key: string): string {
  return contactFieldKey(key).replace(/[\s_\-–—]+/g, '');
}

const attributeLabels: Record<string, string> = Object.fromEntries([
  'Check In Date', 'Check Out Date', 'Hotel Name', 'Location', 'Car Time',
  'Drop Location', 'Departure Date', 'Person', 'Sim Issue', 'Contact person', 'Link', 'source',
].map(label => [contactAttributeIdentity(label), label]));

export function canonicalContactAttributeName(key: string): string {
  const identity = contactAttributeIdentity(key);
  if (!identity) return 'Unnamed Field';
  return Object.prototype.hasOwnProperty.call(attributeLabels, identity)
    ? attributeLabels[identity] : key.trim().replace(/\s+/g, ' ');
}

/** Remove the retired compatibility property from this account's API output. */
export function presentContactFields<T extends Record<string, any>>(contact: T): T {
  if (!usesContactAttributesOnly(contact)) return contact;
  const result = { ...contact };
  delete result.custom_fields;
  return result;
}

export function synchronizedContactFields(input: any, stored: any = {}): Record<string, any> {
  if (input.attributes === undefined && input.custom_fields === undefined) return {};
  const attributesOnly = usesContactAttributesOnly({ ...stored, ...input });
  const result: Record<string, unknown> = {};
  const keys = new Map<string, string>();
  const incoming = new Map<string, unknown>();
  const merge = (source: unknown, label: string, validate: boolean) => {
    for (const [rawKey, value] of Object.entries(parseContactCustomFields(source, label) || {})) {
      const key = attributesOnly ? contactAttributeIdentity(rawKey) : contactFieldKey(rawKey);
      if (!key) throw new HTTP400Error({ message: 'Contact attribute names cannot be empty' });
      if (validate && incoming.has(key) && JSON.stringify(incoming.get(key)) !== JSON.stringify(value)) {
        throw new HTTP400Error({ message: `Conflicting values for contact attribute "${rawKey.trim()}". Submit one value in attributes or custom_fields.` });
      }
      if (validate) incoming.set(key, value);
      const spelling = keys.get(key) ?? (attributesOnly ? canonicalContactAttributeName(rawKey) : rawKey.trim());
      keys.set(key, spelling);
      Object.defineProperty(result, spelling, { value, enumerable: true, configurable: true });
    }
  };
  // Existing edits take precedence over legacy imports; new input takes precedence over both.
  merge(stored.attributes ?? {}, 'stored attributes', false);
  merge(stored.custom_fields ?? {}, 'stored custom_fields', false);
  merge(input.attributes, 'attributes', true);
  merge(input.custom_fields, 'custom_fields', true);
  return { attributes: result, custom_fields: attributesOnly ? {} : { ...result } };
}

/** Exact keys remain compatible; otherwise only an unambiguous case-insensitive match is allowed. */
export function findContactFieldKey(source: any, key: string, attributesOnly = false): string | undefined {
  if (!source || typeof source !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(source, key)) return key;
  const identity = attributesOnly ? contactAttributeIdentity : contactFieldKey;
  const matches = Object.keys(source).filter(candidate => identity(candidate) === identity(key));
  if (matches.length > 1 && matches.some(candidate => JSON.stringify(source[candidate]) !== JSON.stringify(source[matches[0]]))) {
    throw new HTTP400Error({ message: `Ambiguous contact attribute "${key}". Remove conflicting duplicate attributes.` });
  }
  return matches[0];
}
