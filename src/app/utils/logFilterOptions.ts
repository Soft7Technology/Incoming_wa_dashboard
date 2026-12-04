export const logTypes = [
  ['USER', 'User account and profile changes'], ['AUTH', 'Sign-ins and delegated login sessions'],
  ['MESSAGE', 'Message operations'], ['SUBSCRIPTION', 'Plan assignments and subscription changes'],
  ['CAMPAIGN', 'Campaign creation, updates and execution'], ['WALLET', 'Credit and wallet operations'],
  ['CONTACT', 'Contact creation, edits, imports and deletion'], ['CHATBOT', 'Chatbot operations'],
  ['WABA', 'WhatsApp Business account operations'], ['COMPANY', 'Company configuration changes'],
  ['API_REQUEST', 'Authenticated API requests with HTTP result and duration'],
  ['TEAM', 'Team and permission operations'], ['TEMPLATE', 'Message template operations'],
  ['SUPPORT', 'Support ticket operations'], ['WEBHOOK', 'Recorded webhook events'], ['API_KEY', 'API key management'],
].map(([value, description]) => ({ value, description }));

export function normalizeLogQuery(query: Record<string, unknown>) {
  const result = { ...query };
  for (const key of ['type', 'entity_type', 'action', 'status', 'user_id', 'actor_id', 'target_id', 'company_id', 'time_frame']) {
    if (typeof result[key] !== 'string') continue;
    const value = (result[key] as string).trim();
    if (!value || /^all(?: users| types| actions| statuses| time)?$/i.test(value)) delete result[key];
    else result[key] = value;
  }
  for (const key of ['type', 'entity_type']) if (typeof result[key] === 'string') {
    const value = (result[key] as string).toUpperCase();
    result[key] = value === 'SUBSCRIBE' ? 'SUBSCRIPTION' : value;
  }
  if (typeof result.time_frame === 'string') {
    const frames: Record<string, string> = { 'last 7 days': '7days', 'last 30 days': '30days', 'last 90 days': '90days' };
    result.time_frame = frames[result.time_frame.toLowerCase()] || result.time_frame.toLowerCase();
  }
  return result;
}

export const auditTypeSql = `CASE
  WHEN a.action LIKE 'user.impersonation.%' THEN 'AUTH'
  WHEN a.action LIKE '%credit%' OR a.action LIKE 'wallet.%' THEN 'WALLET'
  WHEN a.action LIKE '%plan%' OR a.action LIKE 'subscription.%' THEN 'SUBSCRIPTION'
  WHEN a.action LIKE 'user.%' THEN 'USER'
  WHEN a.action LIKE 'company.%' THEN 'COMPANY'
  ELSE UPPER(SPLIT_PART(a.action, '.', 1)) END`;
