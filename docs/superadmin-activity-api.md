> Release update (2026-12-04): backend commit `cfe407d` is deployed on both API replicas and both worker deployments. The login-grants migration is applied. Live activity/audit filters, billing fee reads and single-use login exchange passed. Earlier local-only status statements below describe the pre-release state. The admin frontend callback remains a separate requirement.

# Superadmin activity and audit APIs

Base: `https://api.simpleflow.in/v1`. All endpoints below require a current active superadmin's Bearer token. This change is local, not deployed.

| Screen/tab | GET endpoint |
| --- | --- |
| All activity | `/super-admin/activity-logs` |
| Summary cards | `/super-admin/activity-logs/summary` |
| User activity | `/super-admin/users/:userId/activity-logs` |
| User summary | `/super-admin/users/:userId/activity-logs/summary` |
| Contact events | `/super-admin/users/:userId/contacts/activity-logs` |
| Campaign events | `/super-admin/users/:userId/campaigns/activity-logs` |
| API requests | `/super-admin/users/:userId/api-logs` |
| Administrative audits | `/super-admin/audit-logs` |
| Audits targeting a user | `/super-admin/users/:userId/audit-logs` |

Existing `/activities`, `/audit` and company-scoped endpoints remain compatible. Contact/campaign endpoints return activity events, not current contact/campaign records.

## Activity filters and frontend fields

Use `page=1&limit=20` (limit capped at 100), `user_id`, `company_id`, `type` (CONTACT, CAMPAIGN, AUTH, MESSAGE, API_REQUEST, etc.), `action`, `status`, `entity_id`, `search`, `date_from`, `date_to`, or `time_frame=today|yesterday|7days|30days|90days`. Search matches descriptions, actions, types, user name and email. Path user IDs and dedicated tab types override conflicting query filters. Date-only bounds use UTC and include the complete end day; timestamp end bounds are exclusive. Dates and time_frame intersect when both are supplied.

Standard response: `data.data` is the row array and `data.pagination` has `page`, `limit`, `total`, `totalPages`. Render `description` as plain text in the Activity column, `user_name`/`user_email` for the user, `entity_type` for Type, `action` for Action, and `created_at` for Time. Also available: request_method, api_endpoint, ip_address and user_agent when recorded. Never render descriptions as HTML.

Summary returns status counts in `data`, including INFO, SUCCESS, WARNING and ERROR (additional legacy statuses may appear). Pass the same filters as the table; counts cover all matching rows, not just the page. The user selector can use the existing `/super-admin/users` endpoint. Reset page to 1 when changing filters.

## Request coverage

New API requests finishing with an authenticated `userId` under `/v1` get a separate API_REQUEST event, including GET, writes and failures. The description includes HTTP status and duration. HTTP 4xx is WARNING and 5xx ERROR. Domain activity and request activity are separate events; summary counts are events, not unique requests. Delegated sessions identify the initiating superadmin in the description.

Request logs deliberately omit bodies, query strings, authorization headers, cookies and actual route parameter values. Endpoints use a namespace plus the matched route template; nested router mount names may be omitted. Requests without an established authenticated user (including rejected credentials), public webhooks, unfinished/disconnected responses and background jobs are not captured by this middleware. Existing business logs may cover some of these separately. Writes are best-effort after response completion; storage failures do not fail the API. This is operational history, not guaranteed forensic capture. No old API history is backfilled. Monitor storage growth and define an operational retention policy before high-volume use.

## Audit logs

Audits are existing administrative changes recorded in `superadmin_audit_logs`, separate from API access events. Filters: `actor_id`, `target_id`, `company_id`, `action`, `search`, `date_from`, `date_to`, `page`, `limit`. The user-specific endpoint fixes target_id to the path user; actor_id identifies the administrator who acted. Audits also accept type (or entity_type), status, time_frame and user_id (an alias for target_id).

Rows include id, actor_id, actor_name, actor_email, company_id, target_id, action, reason, created_at and a frontend-ready description. Raw change objects are omitted to avoid exposing stored sensitive fields. Format the description as plain text; display the actor separately from the target. Audits only cover actions already instrumented with transactional administrative audit records; this endpoint does not invent audits for historical or uninstrumented actions.

No clear/delete API is added: hide the screenshot's Clear Logs control for these read-only endpoints. Export can page through filtered results but is not an atomic snapshot.

## Dropdown query integration (filter update)

The audit endpoint previously rejected type, time_frame, status and user_id as unsupported fields, producing HTTP 400. These query fields are now supported. This is a local backend change and requires deployment.

Fetch GET /super-admin/log-filter-options for type values/descriptions, severity descriptions and time-frame values. Use the returned value in the query and a friendly label in the UI.

Example for the screenshot:
GET /super-admin/audit-logs?search=ytubebilli%40gmail.com&user_id=USER_UUID&type=WALLET&time_frame=7days&page=1&limit=20

Replace USER_UUID with the selected user's actual UUID, not email or display name. Omit action when All Actions is selected. Empty values, all, All Types, All Actions and All Users are accepted as no filter. Subscribe maps to SUBSCRIPTION; Last 7 Days maps to 7days. Wallet and other type labels are case-insensitive.

Audit user_id/target_id selects the target of an administrative change; actor_id selects the administrator who performed it. Search includes actor and target names/emails. action accepts the full stored action (company.credit) or its final operation (credit), case-insensitively. All supplied filters intersect. Rows and pagination totals use identical filters. Dedicated user routes always enforce the path target.

Administrative audits have no historical severity column: completed audit entries are classified SUCCESS. INFO/WARNING/ERROR filters return no audit entries; they do not fabricate failures. Audit types are derived from the recorded action: user.impersonation.* is AUTH, credit/wallet operations are WALLET, plan/subscription operations are SUBSCRIPTION, and other company/user operations are COMPANY/USER. Other prefixes map to their uppercase name. Each row includes entity_type, status, actor details, target details and description.

For the screenshot's combined user event screen (messages, contacts, campaigns, login, wallet and failed requests), use /super-admin/activity-logs with the same filters and /super-admin/activity-logs/summary for its severity cards. This source contains business activities and request outcomes; /audit-logs is specifically administrative change history. A valid filter with no recorded events returns an empty array, not HTTP 400.

Types:
- USER: user account/profile events.
- AUTH: sign-in and delegated login events.
- MESSAGE: message operations.
- SUBSCRIPTION (label Subscribe): plan and subscription changes.
- CAMPAIGN: campaign configuration and execution events.
- WALLET: credit/wallet operations.
- CONTACT: contact changes and imports.
- CHATBOT: chatbot operations.
- WABA: WhatsApp Business account operations.
- COMPANY: company configuration changes.
- API_REQUEST: authenticated API calls and their HTTP results.
- TEAM, TEMPLATE, SUPPORT, WEBHOOK, API_KEY: events for the named resource when instrumented.

Severities:
- INFO: informational events explicitly recorded with this status.
- SUCCESS: successful activity; API responses below HTTP 400.
- WARNING: warnings, including API HTTP 4xx responses.
- ERROR: errors, including API HTTP 5xx responses.

Historical events retain their recorded classifications. Type availability does not guarantee every operation was instrumented.
