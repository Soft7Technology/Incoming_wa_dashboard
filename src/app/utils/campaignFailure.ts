type Guidance = [reason: string, suggested_solution: string, action: string];

// Code meanings: https://developers.facebook.com/documentation/business-messaging/whatsapp/support/error-codes
const guidance: Record<string, Guidance> = {
  '190': ['WhatsApp authorization expired.', 'Reconnect the WhatsApp account.', 'reconnect_whatsapp'],
  '131026': ['Recipient could not be reached.', 'Confirm the number and ask the recipient to check WhatsApp access, terms and app updates.', 'check_contact'],
  '130429': ['Sending rate exceeded.', 'Wait and reduce sending frequency.', 'wait'],
  '131056': ['Recipient sending rate exceeded.', 'Wait before contacting this recipient again.', 'wait'],
  '131049': ['Marketing delivery limited by Meta.', 'Wait at least 24 hours; delivery may remain restricted.', 'wait'],
  '131050': ['Recipient stopped marketing messages.', 'Exclude this recipient from marketing campaigns.', 'review_opt_out'],
  '131042': ['WhatsApp billing issue.', 'Check the payment method in WhatsApp Manager.', 'check_billing'],
  '131047': ['Customer service window closed.', 'Use an approved template.', 'edit_template'],
  '132000': ['Template variable count mismatch.', 'Map every required template variable.', 'edit_variables'],
  '132012': ['Template variable format mismatch.', 'Correct variable types and formats.', 'edit_variables'],
  '132001': ['Template unavailable.', 'Check template approval, name and language.', 'edit_template'],
  '132015': ['Template paused.', 'Improve template quality and wait for approval.', 'edit_template'],
  '132016': ['Template disabled.', 'Create a new template with different content.', 'edit_template'],
  '131053': ['Media upload failed.', 'Check media format and accessibility.', 'check_media'],
  '131031': ['WhatsApp account restricted.', 'Review account health in WhatsApp Manager.', 'review_account'],
  SEND_OUTCOME_UNCONFIRMED: ['Delivery outcome is unconfirmed.',
    'Check message history and delivery updates before creating another campaign; this message may already have been sent.', 'review_delivery'],
  ECONNABORTED: ['Delivery outcome is unconfirmed after a timeout.',
    'Check message history and delivery updates before sending again.', 'review_delivery'],
  ETIMEDOUT: ['Delivery outcome is unconfirmed after a timeout.',
    'Check message history and delivery updates before sending again.', 'review_delivery'],
};

/** Presentation only: never changes a recipient's terminal status or schedules a retry. */
export function campaignFailure(status: unknown, code: unknown, message: unknown) {
  if (status !== 'failed') return null;
  const normalizedCode = code == null || String(code).trim() === '' ? 'UNKNOWN' : String(code).trim();
  const entry = Object.prototype.hasOwnProperty.call(guidance, normalizedCode) ? guidance[normalizedCode] : undefined;
  return {
    code: normalizedCode,
    reason: typeof message === 'string' && message.trim() ? message.trim() : entry?.[0] || 'Message failed without a recorded reason.',
    suggested_solution: entry?.[1] || 'Review the error details and message history. Contact support with the campaign and message IDs if the cause is unclear.',
    action: entry?.[2] || 'contact_support',
    automatic_retry: false,
  };
}
