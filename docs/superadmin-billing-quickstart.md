> Release update (2026-12-04): backend commit `cfe407d` is deployed on both API replicas and both worker deployments. The login-grants migration is applied. Live activity/audit filters, billing fee reads and single-use login exchange passed. Earlier local-only status statements below describe the pre-release state. The admin frontend callback remains a separate requirement.

# Superadmin billing and dashboard login

API base: `https://api.simpleflow.in/v1`. These routes exist in the backend source. This guide does not assert that the current production release includes their migrations or the admin frontend login callback.

All `/super-admin` requests require `Authorization: Bearer <superadmin-token>`. Send `Content-Type: application/json` for request bodies. Responses use the standard success envelope with the result in `data`.

## Monthly and yearly platform fees

Read: `GET /super-admin/billing/platform-fees`.

Update: `PUT /super-admin/billing/platform-fees`:

```json
{"monthly_fee_paise":14900,"yearly_fee_paise":149000}
```

Both fields are required. These example values mean INR 149 and INR 1,490; they have not been applied to any account. Values must be integer paise from 0 to 100000000. Free plans always have zero platform fee. This is the company's wallet fee for assigning/activating a paid plan, separate from its customer subscription price. Changing settings does not itself charge a wallet or reprice an already quoted checkout.

## Feature add-ons

Read available feature definitions: `GET /super-admin/billing/features`. Use the returned active keys with `addon_allowed: true` for a feature selector. Existing keys include `Contact`, `Campaign`, `TeamInvite`, `WabaNumber`, `Chatbot`, and `AiAssistant`. Tags, messages and custom columns are unmetered and cannot be add-on packs.

Read all packs: `GET /super-admin/billing/addons`.

Create: `POST /super-admin/billing/addons`:

```json
{"name":"Extra 1000 contacts","feature_key":"Contact","units":1000,"price_paise":5000,"active":true}
```

Edit: `PATCH /super-admin/billing/addons/:id`:

```json
{"price_paise":7500,"units":1000,"active":true}
```

Editable fields: name, units, price_paise, active. Feature key is immutable. Units and prices must be positive integers. `DELETE /super-admin/billing/addons/:id` disables the pack while retaining historical purchases.

Register a feature: `POST /super-admin/billing/features`:

```json
{"key":"ExampleCapacity","label":"Example capacity","kind":"capacity","description":"Example only; requires application enforcement","addon_allowed":true}
```

Kinds are `capacity` and `usage`. Registering a definition does not implement a new product capability or enforce its consumption; application integration is required. Use existing supported features for purchasable packs. Packs are charged once until the current plan expires, not recurring monthly/yearly subscriptions. The paid plan must explicitly enable the pack and include the corresponding enabled finite feature limit. See [full plan/add-on integration](dynamic-plan-addons.md) for plan selection and purchase endpoints.

## Direct login action

`POST /super-admin/users/login-as`:

```json
{"email":"Operations@thersvpdesk.com","reason":"Customer support"}
```

Open returned `data.login_url`. It targets `https://admin.soft7.in/auth/superadmin#code=...`, expires after two minutes, and can be used once. The admin callback must read and remove the fragment, then call `POST /auth/superadmin/exchange` with `{"code":"..."}` and initialize the normal login store from the returned session. The session lasts 15 minutes with the target user's permissions. No user password is returned or changed.

Activity history: `GET /super-admin/users/:userId/activities?page=1&limit=20`.

See [login integration and migration requirements](superadmin-login-api.md). Until that callback and backend migration are deployed, the generated URL is not an end-to-end working login button. No production fees or add-ons were changed while preparing this guide.
