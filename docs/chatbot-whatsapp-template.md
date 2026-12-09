# WhatsApp template node

Node key: `whatsApp-template`. Alias: `@whatsapp/send-template-message`.

The frontend adds a Template section to the chatbot editor. This backend change does not add the visual editor section itself.

## Fetch approved templates

`GET /v1/admin/chatbot/whatsapp-templates?phone_number_id=<local UUID or Meta phone ID>`

Send the normal dashboard Bearer token. The number must belong to the authenticated owner and company. Returns approved, non-deleted templates for that number's WABA in `data`. Existing `/templates` chatbot routes are the ready-made flow library, not WhatsApp message templates.

Each item contains `id`, `name`, `language`, `category`, `components`, `supported` and `variables`. Generate inputs from `variables[].key`, `type` and `description`. Disable unsupported templates and show `reason`. This reads synchronized template records; use the existing template sync API to refresh approval state from Meta first when needed.

## Save node

Include this node in the existing chatbot flow-save request:

```json
{
  "id": "template-node-1",
  "type": "message",
  "data": {
    "key": "whatsApp-template",
    "attributes": {
      "template_id": "<selected template UUID>",
      "variables": {
        "body.1": "{{customer_name}}",
        "header.media_url": "{{ticket_url}}",
        "button.0.1": "{{booking_id}}"
      }
    }
  }
}
```

Only supply keys returned for the selected template. No variables means `{}`. Values can be literal text, numbers, booleans, or `{{session_variable}}` references, including nested paths. Missing session variables fail rather than silently sending empty values. Contact attributes must first be available in session variables; this node does not implicitly load arbitrary contact columns.

Supported: positional/named body and text-header variables, IMAGE/VIDEO/DOCUMENT headers via HTTPS `header.media_url`, dynamic URL-button suffixes, static footer, phone and quick-reply buttons. Unsupported structures such as carousel/location/copy-code are marked unsupported. The exact variable schema comes from the renderer, not a hard-coded frontend list.

At send time the backend rechecks approval, company and WABA, then uses the regular message service (including its access, opt-out and message-record handling). Recipient and sender come from the chatbot session, not user-supplied template parameters. A template with connected quick-reply buttons waits at that node. Clicking a button follows its exact outgoing edge. A template without button branches continues along its default edge as before.

This source change requires backend deployment and frontend editor integration. No live messages are sent during tests.

## Connect template buttons in the frontend

The approved-template picker now returns `quick_reply_buttons`, each with `id`, `index`, `title` and `type`. `index` is the zero-based position in the complete approved BUTTONS array, including URL and phone buttons. Preserve that index when displaying only quick replies.

Save the selected quick replies in `data.attributes.buttons`, and use each button's ID as its output handle. For example:

```json
{
  "template_id": "SELECTED_TEMPLATE_UUID",
  "variables": {},
  "buttons": [
    { "id": "qr_1", "index": 1, "type": "QUICK_REPLY", "title": "Sales" },
    { "id": "qr_2", "index": 2, "type": "QUICK_REPLY", "title": "Support" }
  ]
}
```

Connect these handles using the existing flow-save API:

```json
[
  { "source": "template-node-1", "sourceHandle": "qr_1", "target": "sales-node" },
  { "source": "template-node-1", "sourceHandle": "qr_2", "target": "support-node" }
]
```

The saved `data.sourceHandle` form is also supported. Existing custom button IDs can be retained when their `index` is saved in `attributes.buttons`. Canonical `qr_<index>` handles work without that array. Do not use button labels as IDs or renumber filtered quick replies. Allow one target per button. Remove obsolete button edges when selecting a different template.

When button branches exist, the runtime sends the template once, stays on the template node, and ignores any default continuation until a button is selected. The backend generates opaque payloads for Meta and validates button indexes against the approved template again before sending. Unconnected quick replies, removed branches and stale payloads do not select another branch or restart a keyword flow. URL and phone buttons do not supply chatbot reply events and must not expose branch handles. Previously sent templates do not gain the new payloads; start a fresh conversation to test a newly sent template.

This follows Meta's [quick-reply payload contract](https://whatsapp.github.io/WhatsApp-Nodejs-SDK/api-reference/types/button_parameter_object/). No separate button-send endpoint or database migration is required. Publish the saved flow through the existing editor workflow. The backend does not add visual handles to a separately maintained frontend.
