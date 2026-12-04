> Release update (2026-12-04): backend commit `cfe407d` is deployed on both API replicas and both worker deployments. The login-grants migration is applied. Live activity/audit filters, billing fee reads and single-use login exchange passed. Earlier local-only status statements below describe the pre-release state. The admin frontend callback remains a separate requirement.

# Superadmin dashboard login and profile activity

Backend implementation is local. Deployment requires the `20261204000001_superadmin_login_grants.ts` migration and the frontend callback described below. This API does not use or expose the target user's password.

## Create a login link

`POST /v1/super-admin/users/login-as`

Requires `Authorization: Bearer <superadmin-token>` and JSON:

```json
{"email":"Operations@thersvpdesk.com","reason":"Customer support"}
```

`reason` is optional. Supply optional `company_id` if the email matches multiple accounts. The authenticated actor must still be an active superadmin. The target must be active, non-superadmin, and belong to an active company (existing explicit company suspension exceptions are respected).

The normal success envelope's `data` contains `login_url`, `expires_at`, `expires_in: 120`, and basic `user` details. The URL has the form `https://admin.soft7.in/auth/superadmin#code=<single-use-code>`. Treat this link as a credential; do not log, email, or persist it.

## Admin frontend callback (required)

1. The users-list action calls the protected endpoint above and opens `data.login_url` in the admin dashboard.
2. Implement `/auth/superadmin` on the admin frontend. Read `code` from the URL fragment and immediately remove the fragment using `history.replaceState` before loading analytics or other third-party resources.
3. Call `POST /v1/auth/superadmin/exchange` with `{"code":"<code>"}`. No superadmin token is needed for this request. Browser Origin must be `https://admin.soft7.in`; ensure deployment CORS permits that origin.
4. The response envelope's `data` contains the regular login session fields: `data` (user), `company`, `token`, and `expiresIn`, plus `impersonation` and `redirect_url`. Initialize the existing frontend login store with this session, then navigate to `/`. Show an acting-as-user indicator and logout action. Keep the superadmin session on its own origin.
5. Handle expired/used links by asking the superadmin to generate a new one. Do not automatically retry an exchange after an ambiguous network failure: it may already have consumed the code.

The resulting session lasts 15 minutes and retains the target user's role and permissions. Each authenticated request checks that the initiating superadmin remains active and authorized. Delegation does not overwrite the user's last-login timestamp or permit the delegated token to reset a password. Existing application authorization still applies.

## User profile activities

`GET /v1/super-admin/users/:userId/activities?page=1&limit=20`

Requires a superadmin token. `/users/:userId/activity` is an alias. Supports the existing activity collection filters (`search`, `status`, `from`, `to`). Company and user scope are resolved from the path user, not from caller-supplied filter overrides. The existing company-scoped activity endpoint remains available.

Successful delegated login creates a LOGIN/AUTH activity on the target profile identifying the superadmin, session and reason. Subsequent activities recorded through the shared activity model identify the superadmin in their description. This covers existing instrumented activities, not every HTTP request. Link issuance and exchange are also recorded separately in `superadmin_audit_logs` without tokens or raw codes.

## Verification and release

Run `npm run test:superadmin-login` and `npx tsc --noEmit --incremental false`. Apply the new database migration through the normal release process before enabling the endpoints. Coordinate backend deployment with the frontend callback; the generated link cannot log in through an unimplemented frontend page. No live database migration or deployment has been performed for this feature.
