# Campaign fixes and frontend integration

The backend supports tag selection by IDs or names, resolves Contact Name without substituting a phone number, and returns actionable failure information. These are API changes in this repository; the dashboard frontend must implement the controls below. No database migration is required.

Examples use `/v1/admin/campaigns` with the existing bearer authentication. The API-key equivalent is `/v1/api/campaigns`. Successful responses wrap the endpoint result in `data`.

## 1. Select contacts by tags

Use tag IDs as dropdown values and tag names as labels. Send the same sender and filters to preview and create:

```http
POST /v1/admin/campaigns/preview-recipients
```

```json
{
  "phone_number_id": "661886587013056",
  "contact_filters": {
    "tag_ids": ["87af00e3-cdf0-4c59-9950-143dbadf5ebc"]
  }
}
```

Read `data.total_recipients` and `data.contacts`. Re-run preview when the sender, tags, lists or direct numbers change. Ignore stale preview responses from earlier selections. Disable campaign submission while the current preview is loading or has zero matches.

Compatibility: `contact_filters.tags` accepts names such as `["VIP"]` or UUID strings. Name matching ignores capitalization and surrounding whitespace. When both arrays are supplied, their tags are combined. A contact matches **any** selected tag; lists, attributes and direct-number restrictions further narrow the result. Contacts remain scoped to the selected sender and account, with opted-out numbers excluded and duplicate recipient numbers removed.

Every selected tag must be available to the owner and company. Deleted, foreign or partially missing selections return HTTP 400 with `error.code: "CAMPAIGN_CONTACT_TAGS_NOT_FOUND"`. Display the error next to the tag selector and refresh its options. Malformed tag arrays also return HTTP 400. Never remove an invalid tag filter and submit again automatically, because this could select a wider audience. Empty tag arrays mean no tag restriction.

The separate eligible-contacts GET endpoint retains its existing `tag_ids` UUID query contract. Use IDs there, not display labels or `tags`.

## 2. Contact Name variables

Bind the **Contact Name** selector to `contact.name`:

```json
{
  "parameter_mapping": {
    "1": { "field": "contact.name", "fallbackValue": "Guest" }
  }
}
```

The backend prefers the contact's stored name. When that name is missing, empty or a phone-number placeholder, it looks for a real `fullName`, `name` or `Contact Name` in imported attributes, then legacy custom fields. The attributes-only account uses attributes exclusively. Legacy name mappings (`fullName`, `contact.fullName`, `contactName`, `contact_name` and `Contact Name`) resolve through the same path.

If the only stored name is a number, resolution returns null and the configured fallback applies. New contacts created from direct numbers have a null name. Existing rows are not rewritten. Existing empty-string mapping behavior remains: an explicitly empty name without an imported name stays empty, while null/missing names use the fallback.

The fallback input is a user-entered literal, such as `Guest`; never initialize it with `phone_number`. The recipient preview returns the resolved display name in `contacts[].name`. For the preview greeting use `contact.name ?? fallbackValue ?? ""`, without a phone-number fallback. Keep phone numbers in their own recipient column. A real name always takes precedence over `fallbackValue`.

Resolved variables are snapshotted when a campaign is created. These changes apply to newly created campaigns; existing campaign messages retain their saved variables. See [parameter mapping](campaign-parameter-mapping.md) for other variable types.

## 3. Failed messages: reason and suggested solution

```http
GET /v1/admin/campaigns/:id/messages?status=failed&page=1&pageSize=20
```

The result remains `{ data: [...], pagination: {...} }` inside the response's outer `data`. Every recipient row now includes `failure`, which is null for non-failed statuses:

```json
{
  "campaignMessageId": "RECIPIENT_MESSAGE_UUID",
  "contactId": "CONTACT_UUID",
  "status": "failed",
  "errorCode": "132000",
  "errorMessage": "Body expects 2 parameters, received 1",
  "failure": {
    "code": "132000",
    "reason": "Body expects 2 parameters, received 1",
    "suggested_solution": "Map every required template variable.",
    "action": "edit_variables",
    "automatic_retry": false
  }
}
```

Add **Failure reason** and **Suggested solution** columns, or show the solution in an expandable row on smaller screens. Show the code beside the reason and render provider text as plain text. Use the row's effective `status` for badges and filters, rather than `messageStatus` or `campaignMessageStatus` individually. Keep the existing raw error fields available for support.

Use `failure.action` to navigate to the relevant screen or show instructions:

| Action | Frontend behavior |
| --- | --- |
| `edit_variables` | Open a new campaign draft with variable mappings available for correction. |
| `edit_template` | Open template selection or management. |
| `check_contact` | Open the contact for review. |
| `reconnect_whatsapp` | Open WhatsApp connection settings. |
| `check_billing` | Direct the user to WhatsApp billing settings. |
| `check_media` | Open media/URL configuration in a new draft. |
| `review_account` | Direct the user to account health in WhatsApp Manager. |
| `review_opt_out` | Show the recipient preference and exclusion instructions. |
| `wait` | Show the supplied advice without an immediate resend button. |
| `review_delivery` | Open message history; an unconfirmed send may already have reached the recipient. |
| `contact_support` or an unfamiliar action | Show the solution and copyable campaign/message IDs for support. |

These actions are navigation hints, not API endpoints or permission to send automatically. Failure guidance is derived when read, so historical failures also receive guidance from their saved codes. Unknown codes preserve the recorded reason and return generic support advice. New webhook failures retain `error_data.details` when Meta supplies it. Code meanings follow [Meta's error reference](https://developers.facebook.com/documentation/business-messaging/whatsapp/support/error-codes).

After fixing a confirmed failure, the user may explicitly create a new campaign for the reviewed recipients. There is no retry-failed endpoint: rebroadcast and automatic retries remain disabled. Do not resend an entire audience, include opted-out recipients, or retry unconfirmed sends without reviewing delivery history. See [campaign sending policy](campaign-no-retry.md).

## 4. Stats and progress

`GET /v1/admin/campaigns/:id/stats` adds:

| Field | Meaning |
| --- | --- |
| `pending_count` | Recipients awaiting processing. |
| `skipped_count` | Recipients intentionally excluded during processing. |
| `processed_count` | Recorded recipient count minus pending count, including failures and skips. |
| `progress_percentage` | Processed / recorded recipient count, as a number from 0 to 100; zero for an empty campaign. |
| `failure_breakdown` | Groups with `error_code`, `error_message`, numeric `total` and the same `failure` object used on recipient rows. |
| `detailed_stats.total_count` | Current number of recorded campaign recipient rows. |

Existing `sent_count`, `delivered_count`, `read_count`, `failed_count` and cost fields remain. Numeric totals are returned as JSON numbers. Build a **Failure breakdown** table from `failure_breakdown`: reason, affected count, suggested solution. Clicking a group can open the Failed tab; group-specific server filtering is not added by this change.

The status counters are mutually exclusive **current status** buckets. A read message is counted in `read_count`, not also in `sent_count` and `delivered_count`:

```text
total_count = pending_count + sent_count + delivered_count
            + read_count + failed_count + skipped_count
processed_count = total_count - pending_count
```

For cumulative funnel cards, compute `sent + delivered + read` for currently successful sends and `delivered + read` for delivered-or-read. Label those cards accordingly; `status=sent` lists only the exclusive sent bucket. Avoid dividing by zero in percentage cards. `total_recipients` remains the original audience size; use `detailed_stats.total_count` as the denominator for current recipient rows, particularly if contacts were subsequently deleted.

Stats and recipient filters now apply identical status precedence: skipped first, then failures from either table, then the linked message's sent/delivered/read status, then the campaign recipient status. This prevents a recipient appearing in two buckets and includes statuses whose linked message row is absent.

`GET /v1/admin/campaigns/:id/progress` also returns `processed_count`, `skipped_count` and recipient-based `progress_percentage`. It continues to include queue state, `pending_ready_count`, `deferred_count`, `next_retry_at` and sender cooldown. Progress no longer resets to zero when a completed queue job is removed. Deferred recipients are pending unsent recipients; they are not failed-message retries. Claiming a send briefly marks it unconfirmed, so progress and failed counts can change during active execution.

Poll stats and the visible message page every 5–10 seconds while the campaign is active. Refresh when reopening the page or receiving a delivery notification, including after execution completes: delivery and read receipts can arrive later. Treat each response as a snapshot; replace counts instead of incrementing them locally. Separate requests can observe different moments while messages are updating.

Show **Completed** when execution finishes, with the failure count still visible. Completed does not mean every message was delivered. Use campaign-level `failure_reason` for a stopped execution banner; use each row's `failure.reason` for recipient problems. A 100% progress bar measures processing, not delivery success.

## Deployment and verification

Deploy the rebuilt API and campaign worker together. No database migration is needed; new failure fields are computed from existing stored errors. This repository does not contain the dashboard component changes described above.

Regression coverage includes tag payload normalization and account scoping, preview/create consistency, name placeholders and imported names, guidance for known/unknown failures, webhook error details, matching status SQL and numeric counts, completed progress without a queue job, and the existing send-once policy.
