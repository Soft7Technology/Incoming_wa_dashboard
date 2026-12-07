# User webhook events API and frontend

Base: `https://api.simpleflow.in/v1/admin/webhooks`. All management calls require the normal dashboard `Authorization: Bearer <token>`. Ownership is the authenticated `user_id` and company; do not send or trust a user_id from the browser. Only events belonging to that user are forwarded. Team members do not automatically inherit the owner's webhook registrations.

## Register

`POST /v1/admin/webhooks`

```json
{
  "url": "https://your-service.example.com/webhooks/whatsapp",
  "events": ["message.received", "message.sent", "message.delivered", "message.read", "message.failed"],
  "status": "active",
  "max_retries": 3,
  "timeout_ms": 10000
}
```

The standard response envelope contains `data.id`, `data.user_id`, settings and `data.secret`. Save the signing secret when creating the subscription; list/update responses omit it. Custom headers and arbitrary user_id/company_id are rejected. Destinations must use public HTTPS hostnames on port 443. Private/reserved IPv4 targets, literal IPs and redirects are blocked; IPv6-only receivers are not currently supported.

## Manage

| Method | Path relative to base | Purpose |
| --- | --- | --- |
| GET | `/events` | Event keys for the checkbox selector |
| GET | `/` | Your registered endpoints, without signing secrets |
| PUT | `/:id` | Change URL/events/status/retry settings; partial bodies accepted |
| DELETE | `/:id` | Disable and soft-delete your endpoint |
| GET | `/:id/logs?limit=50` | Latest delivery records; limit 1–100 |
| POST | `/logs/:logId/retry` | Retry your failed delivery to an active endpoint |

Pause example: `PUT /:id` with `{"status":"inactive"}`. Retry requires no body. A deleted or another user's endpoint/log returns 404. `max_retries` is 0–5 (retries after the first attempt); timeout is 1000–15000 ms.

## Incoming-message payload sent to your server

```json
{
  "id": "<event UUID>",
  "event": "message.received",
  "version": "1",
  "user_id": "<owner UUID>",
  "company_id": "<company UUID>",
  "created_at": "2026-12-07T10:00:00.000Z",
  "data": {
    "message_id": "<internal message UUID>",
    "wamid": "wamid.example",
    "phone_number_id": "<local sender-number UUID>",
    "from": "919876543210",
    "to": "919000000000",
    "type": "text",
    "timestamp": "2026-12-07T10:00:00.000Z",
    "profile_name": "Customer",
    "content": {"type":"text","text":"Hello"}
  }
}
```

`content` is the stored normalized message, not the full Meta callback. Media may contain a downloaded media URL or only a media ID if download failed. No Meta token or account configuration is forwarded.

## Message-status payload

Same envelope, with `event` equal to `message.sent`, `message.delivered`, `message.read` or `message.failed`:

```json
{
  "message_id": "<internal message UUID>",
  "wamid": "wamid.example",
  "phone_number_id": "<local number UUID>",
  "from": "919000000000",
  "to": "919876543210",
  "type": "template",
  "status": "delivered",
  "timestamp": "2026-12-07T10:00:03.000Z"
}
```

This is the envelope's `data` field. Failed statuses may also contain `error`. Status notifications originate from processed Meta status callbacks for known messages, not merely from accepting a send API request. Duplicate/stale updates can be suppressed by existing message status handling.

## Verify and acknowledge

Headers: `Content-Type: application/json`, `X-Webhook-Event`, `X-Webhook-Delivery` (log UUID), `X-Webhook-Signature` (hex HMAC-SHA256 of the raw JSON body using your signing secret). Verify before processing, using constant-time comparison of equal-length buffers. Return any 2xx promptly. Deduplicate by envelope `id`; retries reuse the saved event and delivery ID. Store and process asynchronously at the receiver. Do not assume arrival ordering.

## Frontend: Webhook Events page

Show a table with endpoint URL, selected events, active/inactive status, last success/failure and actions: Edit, Pause/Resume, Delivery Logs, Delete. Fetch `/events` for the selection labels. Add Webhook opens a form for HTTPS URL, event checkboxes and optional retry/timeout settings. Never let users choose another user_id. After creation show a copyable signing secret once; do not store it in analytics or browser local storage.

The delivery drawer shows event type, time, pending/success/failed status, recorded attempt count, HTTP response code, duration and formatted payload. Provide Copy Payload and Retry for failed deliveries only. Render response/error text as plain text. A retry can resend an event previously processed by a receiver whose acknowledgment was lost.

## Migration and limits

Apply `20261207000001_user_webhooks.ts` before deploying the backend. Existing company-wide registrations retain null user_id and continue receiving legacy payloads; they are deliberately not reassigned to an arbitrary user or exposed through the new user-scoped management view. Existing HTTP/private destinations will fail the strengthened HTTPS delivery rules.

Delivery currently uses the existing in-process sender with persisted logs, not a durable queue. A process restart may leave pending logs without automatic recovery; manual retry accepts failed logs only. Logs currently count completed send cycles rather than each HTTP attempt. No exactly-once delivery is promised. A durable dispatcher and retention policy are separate follow-up work.

This implements the backend API and documents the frontend page; it does not create that page in the separate frontend repository.

## HTTP request history, counts and receiver (7 December 2026)

`webhook_logs` stores one logical event. The separate `webhook_http_attempts` table stores one row before each outgoing HTTP attempt, including retries: webhook/user/company IDs, delivery log ID, event, target URL, complete `request_payload` JSON, status, response HTTP code, `response_body` JSON, error, duration and timestamps. Secrets/signature headers are not stored there. Responses above 8,000 serialized characters are stored as a truncated preview; full outgoing JSON is retained. Historical calls made before this migration cannot be reconstructed.

An attempt means a dispatch attempt, including DNS/connection failures; it does not prove that the receiver got the request. `started` means completion is unknown (for example, a process stopped). `success` means HTTP 2xx, not a WhatsApp delivery status. A `message.failed` event can itself be delivered successfully to a webhook.

| Method | Path relative to management base | Purpose |
| --- | --- | --- |
| GET | `/:id/attempts?page=1&limit=25` | Paginated request/response JSON history: `data.rows`, `total`, `page`, `limit` |
| GET | `/:id/stats` | `data.total_attempts` and groups by `event_type` and `status`, each with `attempts` and distinct `events` |
| POST | `/:id/test` | Send a synthetic event; body `{"event":"message.delivered"}` |
| GET | `/:id/receipts` | Latest 100 signed callbacks received by this backend's built-in receiver |

Attempts and stats accept `event`, `status` (`started`, `success`, `failed`), `from` (inclusive), `to` (exclusive). Example:

```http
GET /v1/admin/webhooks/<id>/attempts?event=message.delivered&from=2026-12-01T00:00:00Z&to=2027-01-01T00:00:00Z&page=1&limit=25
GET /v1/admin/webhooks/<id>/stats?from=2026-12-01T00:00:00Z&to=2027-01-01T00:00:00Z
```

Counts cover that user's selected webhook. To show all registrations, fetch the user's endpoint list and combine per-endpoint attempt counts for the same date filters. Do not sum distinct `events` across success/failed groups: one event may have failed first and succeeded on retry. Do not derive totals from a page of rows.

Test responses return `log_id`, `event_id`, `test:true`. Inspect attempts to determine delivery success; HTTP 200 from the test management API only means the test operation completed. Test payloads have top-level `test:true`, synthetic message IDs and `TEST_SENDER`/`TEST_RECIPIENT`; no WhatsApp message is sent. The test action has a basic persisted 10-events-per-minute check per endpoint.

Built-in receiver: `POST /v1/webhooks/events/receive/<webhook-id>`. Configure a subscription URL as `https://api.simpleflow.in/v1/webhooks/events/receive/<webhook-id>` after creation. It validates the raw-body HMAC, active registration, owning user/company and known delivery. It does not use a dashboard Bearer token. It stores valid received JSON and the JSON acknowledgment in `webhook_receipts`, then returns:

```json
{"received":true,"test":true,"receipt_id":"<uuid>","event_id":"<event UUID>","event":"message.delivered"}
```

The acknowledgment has `test:false` for real events. Receiver records include `delivery_id`, `payload`, `response_body`, `response_status_code:200` and time. The sender saves the actual HTTP acknowledgment in its attempt row. Compare `log_id` with `delivery_id` to trace both sides. The receiver never emits another webhook, so there is no callback loop. Invalid signatures are rejected before payload storage. This receiver is for this backend's outbound events, not a replacement for Meta's webhook endpoint.

Frontend flow: select an endpoint and date range; display Total Attempts, Successful HTTP Calls, Failed Attempts and Incomplete Attempts cards from `/stats`. Add an event filter. Below the cards, show an Attempts table with time, event, status, HTTP code, duration and delivery ID. A row opens tabs for Request JSON, Response JSON and Error; render all content as text. Show a Test badge for `request_payload.test`. Add Send Test with a five-event selector, then refresh stats/attempts. Add a Received tab using `/receipts`, and link matching delivery IDs. The existing Delivery Logs view remains for event-level retries. Display receiver response bodies as text, never HTML.

Required additive migrations: `20261207000001_user_webhooks`, `20261207000002_webhook_http_attempts`, `20261207000003_webhook_receipts`. Request history survives retries; it is not reset by retrying a logical event. No automatic retention deletion or durable restart recovery is implemented.

## Verified account setup

Deployed 7 December 2026 as `incoming-api:webhooks-20261207-r2`; API 2/2, combined worker 1/1 and campaign worker 1/1 healthy. All three migrations applied. Build and eight targeted tests passed. Source has not been pushed to Git.

Account: `aakanksha_acer@gmail.com`; authenticated owner ID `fc3a92b4-8319-45fe-8744-87619b24d328`.

Active subscription: `21a8d3b6-1099-4fb4-be17-c4d859a52e03`.

Receiver URL:
`https://waving-waving-albatross.ngrok-free.dev/v1/webhooks/events/receive/21a8d3b6-1099-4fb4-be17-c4d859a52e03`

All five event types returned HTTP 200 through ngrok. Five outgoing attempt records matched five received payloads and acknowledgment JSON records. An additional public-backend test subscription (`ca95953d-b5e5-44bb-bafa-20b8dcf659b4`) also passed all five events and was then paused to avoid duplicate ongoing callbacks. Across these two subscriptions, ten synthetic test calls succeeded; no WhatsApp messages were sent to contacts. Test subscriptions use `max_retries:0` and `timeout_ms:10000`.

Use the user's Bearer token:

```http
GET /v1/admin/webhooks/21a8d3b6-1099-4fb4-be17-c4d859a52e03/stats
GET /v1/admin/webhooks/21a8d3b6-1099-4fb4-be17-c4d859a52e03/attempts?page=1&limit=25
GET /v1/admin/webhooks/21a8d3b6-1099-4fb4-be17-c4d859a52e03/receipts
POST /v1/admin/webhooks/21a8d3b6-1099-4fb4-be17-c4d859a52e03/test
```

POST body: `{"event":"message.delivered"}`. The ngrok application must keep running to receive future events. These are transport/ownership tests with synthetic data, not proof of a real Meta delivery callback for this account.
