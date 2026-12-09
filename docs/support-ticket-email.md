# Support-ticket email notifications

New requests with `channel=ticket` or `channel=live_chat` notify the configured helpdesk mailbox after the database transaction commits. Customer followup messages also notify that mailbox. When a company admin replies to another user's request, the reply is emailed to the stored ticket email address from the support mailbox. An admin replying to their own request is treated as the requester. Existing ticket and message API responses are unchanged.

Idempotent replays using `client_request_id` or `client_message_id` do not resend email. Rejected messages and rolled back transactions do not send email. Company access, assignment and closed-ticket rules still apply.

Configure `SUPPORT_EMAIL_ENABLED=true`, `SUPPORT_EMAIL_TO`, and `SUPPORT_SMTP_HOST`, `SUPPORT_SMTP_PORT`, `SUPPORT_SMTP_SECURE`, `SUPPORT_SMTP_USER`, `SUPPORT_SMTP_PASS`. These settings are independent of the `SMTP_*` configuration used for password resets and invitations. Store the password in the local ignored `.env` or a Kubernetes Secret, never in a committed manifest. Support email defaults to disabled.

For new requests and customer replies, the recipient is fixed by server configuration and a valid single customer email is used as Reply-To. Staff responses use the ticket's stored customer email as recipient and the configured helpdesk as Reply-To. No recipient override is accepted by the reply API. Invalid customer email addresses prevent the outbound customer email but do not prevent saving the reply.

All notifications contain the ticket ID, customer name/email, subject and the new message as plain text. The authenticated helpdesk account is always the sender. Notifications for one ticket share a subject. This does not provide email inbox ingestion: replies sent directly to the mailbox are received there but are not automatically imported into the dashboard conversation.

Delivery is a bounded, best-effort SMTP attempt after commit. SMTP failure is logged with the ticket ID and error code, without credentials or ticket contents. The saved ticket remains available in the panel. There is no automatic email retry or historical-ticket backfill; SMTP acceptance does not prove inbox delivery.

Before activation, verify SMTP authentication from an API pod using Nodemailer's `verify()` without sending a message. Roll out only the API deployment with the notification code and dedicated support environment settings; background campaign workers do not need restarting. Validate ordinary ticket creation separately from live chat and account emails.

Production uses Hostinger for support notifications:

```dotenv
SUPPORT_EMAIL_ENABLED=true
SUPPORT_EMAIL_TO=help@simpleflow.in
SUPPORT_SMTP_HOST=smtp.hostinger.com
SUPPORT_SMTP_PORT=465
SUPPORT_SMTP_SECURE=true
SUPPORT_SMTP_USER=help@simpleflow.in
```

Set `SUPPORT_SMTP_PASS` to the mailbox password in the deployment Secret. The example environment keeps notifications disabled until credentials are configured. These settings apply to tickets and live chat across all companies. Creating a request notifies support; replying as support notifies the customer. There is no separate customer acknowledgement email on creation.

## Frontend integration

The live-support widget can keep its existing authenticated API calls:

- Create: `POST /v1/admin/support/live/tickets` with `message`, optional `subject`, and a stable UUID `client_request_id`.
- Reply: `POST /v1/admin/support/live/tickets/:ticketId/messages` with `message` and a stable UUID `client_message_id`.
- Legacy ticket creation and reply endpoints use the same notification behavior.

Use a fresh UUID for each new action and reuse it when retrying that action. Render the saved message from the API/SSE as before. Do not issue a separate email request from the browser. The server decides the email recipient using the stored ticket and authenticated sender. No SMTP credentials belong in frontend code.

A successful response means the conversation was saved. Do not display an email-delivered badge: the API does not return delivery receipts. The support contact is `help@simpleflow.in`. No database migration or frontend endpoint change is needed.
