import HTTP400Error from '@surefy/exceptions/HTTP400Error';

export const CAMPAIGN_DOCUMENT_VARIABLE = 'header_document_url';
export const CAMPAIGN_DOCUMENT_FILENAME_VARIABLE = 'header_document_filename';

export function validateCampaignDocumentFilename(value: unknown, contactId?: string): string {
  if (typeof value === 'string' && value.trim() && value.trim().length <= 255 &&
      !/[\u0000-\u001f\u007f/\\]/.test(value) && !/^\.+$/.test(value.trim())) {
    return value.trim();
  }
  throw new HTTP400Error({
    message: `Provide a document filename of 1–255 characters without path separators or control characters${contactId ? ` for contact ${contactId}` : ''}.`,
    details: {
      code: 'CAMPAIGN_DOCUMENT_FILENAME_INVALID',
      field: `parameter_mapping.${CAMPAIGN_DOCUMENT_FILENAME_VARIABLE}`,
      ...(contactId ? { contact_id: contactId } : {}),
    },
  });
}

export function validateCampaignDocumentUrl(value: unknown, contactId?: string): string {
  if (typeof value === 'string' && value.trim() && !/\s/.test(value.trim())) {
    try {
      const url = new URL(value.trim());
      if (['http:', 'https:'].includes(url.protocol) && url.hostname && !url.username && !url.password) {
        return value.trim();
      }
    } catch { /* Return the same validation error for malformed URLs. */ }
  }
  throw new HTTP400Error({
    message: `Provide a valid HTTP(S) document URL${contactId ? ` for contact ${contactId}` : ''}, or configure a document fallback URL.`,
    details: {
      code: 'CAMPAIGN_DOCUMENT_URL_INVALID',
      field: `parameter_mapping.${CAMPAIGN_DOCUMENT_VARIABLE}`,
      ...(contactId ? { contact_id: contactId } : {}),
    },
  });
}

/** A recipient's mapped document must never silently fall back to a shared file. */
export function campaignHeaderDocument(variables: Record<string, unknown>, mediaUploads: any[], component: any) {
  const filename = Object.prototype.hasOwnProperty.call(variables, CAMPAIGN_DOCUMENT_FILENAME_VARIABLE)
    ? { filename: validateCampaignDocumentFilename(variables[CAMPAIGN_DOCUMENT_FILENAME_VARIABLE]) }
    : {};
  if (Object.prototype.hasOwnProperty.call(variables, CAMPAIGN_DOCUMENT_VARIABLE)) {
    return { link: validateCampaignDocumentUrl(variables[CAMPAIGN_DOCUMENT_VARIABLE]), ...filename };
  }
  const media = mediaUploads.find(media => media.type === 'document');
  if (media) {
    return {
      ...(media.media_id ? { id: media.media_id } : { link: media.link || media.url }),
      ...(media.filename || media.name ? { filename: media.filename || media.name } : {}),
      ...filename,
    };
  }
  if (component.example?.header_handle?.[0]) return { link: component.example.header_handle[0], ...filename };
  return undefined;
}
