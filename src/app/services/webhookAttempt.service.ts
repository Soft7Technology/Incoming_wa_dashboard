import db from '@surefy/database';
export default {
  async start(webhook: any, logId: string, eventType: string, payload: any) {
    const [row] = await db('webhook_http_attempts').insert({ webhook_id: webhook.id, log_id: logId,
      company_id: webhook.company_id, user_id: webhook.user_id || null, event_type: eventType,
      request_url: webhook.url, request_payload: JSON.stringify(payload), status: 'started' }).returning('id');
    return row.id;
  },
  async finish(id: string, started: number, response?: any, error?: string) {
    const body = response?.data;
    const serialized = JSON.stringify(body ?? null);
    // Preserve JSON structure for ordinary responses; cap large receiver responses.
    const stored = serialized.length > 8000 ? { truncated: true, preview: serialized.slice(0, 8000) } : body ?? null;
    await db('webhook_http_attempts').where({ id }).update({
      status: response?.status >= 200 && response?.status < 300 ? 'success' : 'failed',
      response_status_code: response?.status ?? null, response_body: JSON.stringify(stored),
      error_message: error || (response && response.status >= 300 ? `HTTP ${response.status}` : null),
      duration_ms: Date.now() - started, completed_at: new Date(),
    });
  },
};
