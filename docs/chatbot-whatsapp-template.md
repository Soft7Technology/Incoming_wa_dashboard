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

At send time the backend rechecks approval, company and WABA, then uses the regular message service (including its access, opt-out and message-record handling). Recipient and sender come from the chatbot session, not user-supplied template parameters. The node advances automatically along its outgoing edge like a text/media node; quick-reply buttons do not automatically create waiting/branching behavior.

This source change requires backend deployment and frontend editor integration. No live messages are sent during tests.
