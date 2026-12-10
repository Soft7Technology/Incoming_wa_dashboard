# Inbox quick replies: frontend integration

Quick replies save frequently used text so an agent can insert it into the inbox composer, edit it, and click Send. For example, save `/welcome` as “Hello! How can we help you?” or `/hours` as the business opening hours.

The library is shared by an account owner and their accepted team members within the same company. The owner manages it; members can search and use it. It is shared across the owner's business phone numbers. It does not change which contacts or chats a member can access.

These are backend APIs. The dashboard components must be implemented in the frontend repository. This feature requires the `20261209000001_inbox_quick_replies.ts` migration before the new API code is enabled. It has no dependency on Cloudflare, SMTP or WhatsApp template approval.

## API contract

All endpoints use the signed-in user's bearer token under `/v1/admin/quick-replies`. Owner, company and membership come from authentication; do not submit ownership fields. Success responses wrap the result in `data`.

| Method | Path | Result |
| --- | --- | --- |
| GET | `/quick-replies?search=welcome&page=1&limit=20` | Search/list the current account's library. |
| GET | `/quick-replies/{id}` | Retrieve one active reply. |
| POST | `/quick-replies` | Owner creates a reply; HTTP 201. |
| PATCH | `/quick-replies/{id}` | Owner updates any of title, shortcut or message. |
| DELETE | `/quick-replies/{id}` | Owner deletes a reply; `data: { "id": "...", "deleted": true }`. |

Create example:

```http
POST /v1/admin/quick-replies
Authorization: Bearer <owner token>
Content-Type: application/json
```

```json
{
  "title": "Welcome message",
  "shortcut": "welcome",
  "message": "Hello! Thank you for contacting us.\nHow can we help you today?"
}
```

Create, get and update return:

```json
{
  "data": {
    "id": "<quick reply UUID>",
    "title": "Welcome message",
    "shortcut": "welcome",
    "message": "Hello! Thank you for contacting us.\nHow can we help you today?",
    "created_at": "<timestamp>",
    "updated_at": "<timestamp>"
  }
}
```

List returns:

```json
{
  "data": {
    "quick_replies": [
      {
        "id": "<quick reply UUID>",
        "title": "Welcome message",
        "shortcut": "welcome",
        "message": "Hello! Thank you for contacting us.\nHow can we help you today?",
        "created_at": "<timestamp>",
        "updated_at": "<timestamp>"
      }
    ],
    "can_manage": true,
    "pagination": { "page": 1, "limit": 20, "total": 1, "total_pages": 1 }
  }
}
```

`can_manage` is false for team members. Use it to show or hide management controls. The API also enforces this independently. Search matches title, shortcut or message, ignoring case. `%` and `_` in search are literal characters. Results sort by shortcut and then ID before pagination. Defaults are page 1 and limit 20; limit can be 1–100. Search is at most 100 characters. Reset to page 1 when the search changes.

Validation:

- `title`: required on create, nonblank, at most 100 characters; trimmed on save.
- `shortcut`: required on create, 1–32 lowercase ASCII letters/digits/underscores/hyphens, starting with a letter or digit. A leading `/` is optional on input and removed on save; uppercase is normalized. Display the stored `welcome` as `/welcome`.
- `message`: required on create, nonblank, at most 4096 characters. Whitespace and line breaks are preserved. This is plain text; render it as text, never as HTML.
- PATCH requires at least one supported field. Unknown fields, null bytes, invalid IDs, malformed search or pagination return HTTP 400.
- Shortcuts are unique among active replies in this owner/company scope. A duplicate returns HTTP 409 with `error.code: "QUICK_REPLY_SHORTCUT_EXISTS"`. Show the API message next to the shortcut field. Deleted shortcuts may be reused.
- Members attempting to create/edit/delete receive HTTP 403. Revoked members lose library access. Missing, deleted and foreign-account reply IDs return HTTP 404.

## Inbox composer

1. Add a **Quick replies** button next to the chat input. Open a searchable popover or mobile bottom sheet showing title, `/shortcut`, and a short message preview.
2. Fetch the library when opening the picker. Debounce search by about 250 ms, URL-encode the search, and ignore stale responses. Load more pages using `pagination`; do not assume the first page is the full library.
3. Support typing `/` at the start of a draft or after whitespace. Search using the text after the slash, without the slash. Show suggestions near the composer. Use arrow keys to move, Enter to select, and Escape to dismiss. While suggestions are open, Enter must select the highlighted reply rather than send the chat message. Avoid interception during IME composition.
4. Selecting a reply inserts its `message` at the caret. For slash suggestions, replace only the active `/shortcut` token. For the toolbar picker, insert at the selection/caret and preserve existing text. Do not silently replace the entire draft. Move the caret after the inserted text and keep focus in the composer.
5. The agent can edit the inserted text before sending. Selecting, creating or editing a saved reply never sends a WhatsApp message. Use the existing Send action only after the user clicks it.
6. If inserted text makes the complete draft exceed the composer's limit, show validation without truncating or sending. Reset the picker on conversation changes and ensure an asynchronous selection cannot insert into a different contact's draft. Preserve the application's per-conversation draft handling.

Use a normal text-message request containing the final edited draft:

```http
POST /v1/admin/messages/send
Authorization: Bearer <current agent token>
Content-Type: application/json
```

```json
{
  "phone_number_id": "<selected internal business phone UUID>",
  "to": "<customer international number>",
  "type": "text",
  "text": {
    "body": "Hello! Thank you for contacting us. How can we help you today?"
  }
}
```

There is no separate quick-reply send endpoint. Saving a reply does not bypass the existing message API's assignment, opt-out, sender or delivery handling. Show send errors using the current inbox behavior and retain the draft if sending fails.

This first version supports saved text. It does not attach media, automatically substitute contact variables or add WhatsApp interactive buttons. Text such as `{{name}}` stays literal; do not advertise automatic substitution. There are no automatic greetings, away messages or chatbot triggers associated with saved replies.

## Manage quick replies

For `can_manage: true`, show **Manage quick replies** and **New quick reply**. The create/edit form has Title, Shortcut, and Message fields, with a message character counter and text preview. Use PATCH for editing. Refresh the list after successful create/update/delete and retain form input on errors.

For deletion, confirm the selected title and shortcut. Removing a saved reply does not alter previously sent messages or text already inserted into a draft. If a reply is deleted while its picker is open, refresh the library; a 404 on fetching a selection should dismiss that entry and leave the draft unchanged. There is no new socket event for library changes; refresh whenever the picker opens and after management actions.

For an empty library, owners see “Save messages you use often” with a create button. Members see “No quick replies available yet.” For no search matches, show a clear empty result rather than the unfiltered list. Announce picker selection to screen readers and make every action keyboard accessible.

## Verification and rollout

Apply the new migration using the repository's existing migration process against the intended deployment database, then deploy the rebuilt API. Review pending migrations before running the migration command. No WhatsApp worker change is needed for saved-reply storage or insertion.

Verify an owner can save `/welcome`, a member can find and insert it, and nothing is sent until Send is clicked. Check that the owner can edit/delete it, another owner's library stays separate, duplicate shortcuts show a useful error, and a member cannot change the shared library. Check multiline drafts, existing draft text, search pagination and switching contacts while the picker is loading.

Backend tests cover validation, CRUD, account boundaries, member access, search/pagination, duplicate handling, deletion, the HTTP response contract and migration SQL. Local tests use isolated database fixtures; they do not send WhatsApp messages or change production data.
