# Support-ticket email notifications

New tickets with `channel=ticket` notify the configured helpdesk mailbox after the database transaction commits. Live-chat creation, replies, and idempotent replays of an existing ticket do not send a new-ticket email. Existing ticket API responses are unchanged.

Configure `SUPPORT_EMAIL_ENABLED=true`, `SUPPORT_EMAIL_TO`, and `SUPPORT_SMTP_HOST`, `SUPPORT_SMTP_PORT`, `SUPPORT_SMTP_SECURE`, `SUPPORT_SMTP_USER`, `SUPPORT_SMTP_PASS`. These settings are independent of the `SMTP_*` configuration used for password resets and invitations. Store the password in the local ignored `.env` or a Kubernetes Secret, never in a committed manifest. Support email defaults to disabled.

The recipient is fixed by server configuration. Emails contain the ticket ID, customer name/email, subject and initial message as plain text. A valid single customer email is used as Reply-To. The authenticated helpdesk account is the sender.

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

Set `SUPPORT_SMTP_PASS` to the mailbox password in the deployment Secret. The example environment keeps notifications disabled until credentials are configured. These settings apply to new support tickets across all companies; they do not send a confirmation email to the customer or notifications for ticket replies.

Verified on 9 December 2026: both running API replicas have support notifications enabled with this sender and recipient. Hostinger MX, SPF and all three standard DKIM records resolve publicly. Creating a support ticket through the production API returned HTTP 200, and its notification arrived in the help mailbox Inbox. The test ticket was subsequently closed. No application rebuild or database migration was required because the notification code was already deployed.
