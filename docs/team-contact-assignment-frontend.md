# Assigned contacts and team inbox: frontend integration

Assigning a contact shares that contact's conversation with selected team members in the same owner's account. The owner still sees the chat. Each selected member sees it in their **Inbox** and **Contacts** after signing into their own account. Unselected members do not gain access through the contact list. Assignment does not transfer contact ownership or change its business phone number.

This repository implements the backend. Apply the dashboard changes below in the frontend repository. No database migration is required for the existing `contacts.assigned_to` UUID array.

## 1. Use real member user IDs

With the owner's bearer token, fetch:

```http
GET /v1/admin/contacts/team/accepted
```

Read `data[]`. Each item contains `id`, `name`, `email`, and `role`. The picker includes only active users with an accepted invitation from this account owner in this company. `id` is **users.id**, not `user_team.id` (the invitation ID). Pending or suspended members cannot be assigned.

Use `id` as the checkbox value and `name`/`email` as labels. Initialize checked values from the selected contact's `assigned_to` array. Do not use invitation IDs from `/team/invites` as assignment values. If the contact was previously assigned to a now-inactive member, preserve a visible unavailable entry until the owner removes it; do not silently change the selection.

## 2. Save the complete selection

```http
PUT /v1/admin/contacts/{contactId}/assigned
Content-Type: application/json
Authorization: Bearer <owner token>
```

```json
{
  "assigned_to": ["<Reception users.id>", "<Sales users.id>"]
}
```

- An **array replaces** the saved selection. Send every checked user ID.
- `[]` or `null` clears the assignment; the owner retains access.
- A single UUID string retains legacy **add-one-member** behavior. Prefer an array for this picker, including when selecting only one member.
- Duplicate IDs are removed. Missing or malformed input returns HTTP 400. A foreign, pending, deleted or inactive member returns HTTP 403. A missing/foreign contact returns HTTP 404. Members cannot change assignments themselves.

Success returns the saved object in `data`, rather than a database update count:

```json
{
  "data": {
    "id": "<contact UUID>",
    "user_id": "<account owner UUID>",
    "company_id": "<company UUID>",
    "phone_number_id": "<internal business phone UUID>",
    "assigned_to": ["<Reception users.id>", "<Sales users.id>"]
  }
}
```

Disable Save while submitting. On success, replace local `assigned_to` with the returned array, update member labels, refresh contact details and the inbox page, then show a non-blocking success toast. Do not show success on a failed response. On failure keep the unsaved selection available and display the API message. Prevent a response for a previously selected contact from updating the current chat.

The existing `PUT /v1/admin/contacts/{id}` contact-edit endpoint also accepts `assigned_to`; it replaces the selection and normalizes a single UUID to a one-item array. The dedicated `/assigned` endpoint is preferred for the assignment picker.

## 3. Show the assigned chat in the member dashboard

The member signs in with their own credentials. Use their bearer token for all requests; never reuse the owner's token or overwrite the member's identity with `owner_id`.

Fetch `GET /v1/admin/team/my-permissions` on dashboard load, when the tab regains focus, and periodically while it is open (for example every 10 seconds). Replace cached permissions with `data.permissions`. Assigned contacts add `contact` and `inbox` to the member's effective navigation permissions. Explicit invitation permissions remain available. If the last assignment is removed, derived permissions disappear unless they were explicitly granted.

Login responses contain the same effective permissions and `owner_id`. An old session created when an invitation had null permissions may have the wrong owner context: sign out and sign back in after deploying the fix. Hiding navigation is not an authorization mechanism; the API independently filters member contacts by assignment.

Distinguish owners from members using the authenticated user ID and `owner_id`. An empty permissions array on a member is not permission to display every navigation item. Keep the owner dashboard's existing navigation policy.

Use the assigned contact's internal `phone_number_id` in the business-number selector, then load:

```http
GET /v1/admin/contacts/{phoneNumberId}?read_status=all&page=1&limit=20&sortBy=last_message_at&sortOrder=desc
```

Read `data.contacts` and `data.pagination`. The API derives the owner/company from authentication and automatically restricts members to their own assignments. Do not send the member's ID as the account owner. No `assigned_to` query is required for members. Owners may add `assigned_to=<member users.id>` to inspect a member's assigned chats.

Inbox `read_status=all` includes conversations with incoming customer history. An assigned contact with no incoming messages is available in Contacts by omitting `read_status`; assignment itself does not create an incoming message or unread badge. Clear search, tags and other filters when navigating to a newly assigned contact.

Open the selected conversation using:

```http
GET /v1/admin/messages/lead/conversations?phone_number_id={phoneNumberId}&leadNumber={internationalCustomerNumber}
```

URL-encode query values. Use the full international customer number, including country code, and the correct business phone. Normal replies use the existing `POST /v1/admin/messages/send` request with `phone_number_id` and `to`. Both endpoints check the member's current assignment. A reassigned member receives HTTP 404 on subsequent requests; close the old chat, clear its cached messages, and refresh the list. Existing mark-read checks also require assignment.

There is no new assignment socket event. Refresh permissions and inbox data on focus and every 10 seconds while the member dashboard is open. Refetch after assignment changes in the owner's UI. Keep displayed counts as response snapshots rather than locally incrementing them.

## Verification

1. Sign in as the owner and select Reception from `/contacts/team/accepted`.
2. Assign a contact with incoming history using `[reception.id]`. Confirm the response contains that ID and the contact's sender ID.
3. In a separate browser session, sign in as Reception, refresh permissions, select that sender and open Inbox. The contact should appear and its history should load.
4. Sign in as an unassigned member; the contact must not appear in that member's contact list and opening its conversation must return 404.
5. Replace the selection with another accepted member, then refresh both dashboards. Reception loses access; the newly selected member gains it. Verify `[]` clears member access while retaining owner access.

Backend coverage exercises assignment payloads, owner/company boundaries, accepted-member IDs, member list filters, session permissions and conversation access after reassignment. Local HTTP tests use isolated database fixtures; they do not alter customer assignments or send WhatsApp messages.
