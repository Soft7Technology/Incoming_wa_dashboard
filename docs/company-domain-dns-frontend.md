# Custom-domain DNS records: frontend integration

The company domain API returns `dns_zone`, `dns_records` and `requires_apex_alias` alongside the existing domain and Cloudflare verification fields. No database migration is required. The dashboard frontend is maintained separately.

Use the existing authenticated endpoints under `/v1/admin/companies`:

- `POST /own-domain` with `{ "domain_name": "app.company.in" }`: register a hostname; the domain object is in `data`.
- `GET /domain`: retrieve this company's custom domain objects from `data[]`.
- `GET /:company_domain/domain`: retrieve a domain object from `data`.
- `GET /domain-status/:domainId`: refresh the provider verification state and DNS proofs; the updated domain object is in `data`.

Each domain object includes this additive response shape:

```json
{
  "domain_name": "app.company.in",
  "dns_zone": "company.in",
  "requires_apex_alias": false,
  "dns_records": [
    {
      "type": "CNAME",
      "purpose": "routing",
      "name": "app",
      "fqdn": "app.company.in",
      "value": "app.soft7.in"
    },
    {
      "type": "TXT",
      "purpose": "ownership",
      "name": "_cf-custom-hostname.app",
      "fqdn": "_cf-custom-hostname.app.company.in",
      "value": "PROVIDER_RETURNED_VERIFICATION_VALUE"
    }
  ]
}
```

Render the DNS table directly from `dns_records`: Type, Name, Value. Copy buttons must copy the exact corresponding field. Remove the hardcoded `@` CNAME name. Do not derive names with `split('.')[0]`: `portal.eu.company.co.uk` requires `portal.eu` in the `company.co.uk` zone. The backend uses public-suffix parsing, including private suffixes, to suggest a registrable zone.

Show “Add these records in the DNS zone company.in” using `dns_zone`. `name` is relative to that suggested zone; `fqdn` is the full record name. For a separately delegated DNS zone or a provider that requests full names, use `fqdn` and follow that provider's input convention. Do not append the zone to `fqdn` again. For example, `app.company.in` already includes `company.in`.

The CNAME target is the platform routing target `app.soft7.in`. Ownership and SSL TXT values come from the saved or refreshed Cloudflare response, without changing their content. The older `ownership_verification` and `ssl_validation_records` fields keep their existing full-name format for compatibility. `dns_records` contains only complete TXT proofs actually supplied by the provider. SSL records use `purpose: "ssl"`; show them when returned. While SSL is initializing and no SSL TXT record exists, show “Certificate verification records are being prepared; refresh status.” Never invent an `_acme-challenge` value or reuse another domain's proof.

Only an apex hostname (for example `company.in`) receives `name: "@"` and `requires_apex_alias: true`. Show that apex routing requires DNS-provider support for CNAME flattening/ALIAS or the platform's supported apex setup. Do not instruct a customer to add an ordinary apex CNAME at a provider that rejects it. Offer a subdomain such as `app.company.in` instead.

Keep HTTP verification instructions separate from DNS rows. Display returned HTTP URL/body only when present. Treat ownership status and SSL status independently; registration success does not mean routing or TLS is live. A pending domain must remain pending until the provider verifies it. Display provider errors using the API's message and error code instead of replacing every failure with “Unable to create your domain request.”

After registration or refresh, replace the displayed record list with the latest API response. Preserve multiple TXT records at the same name when their values differ; Cloudflare may return separate certificate proofs. Use type, full name and value together as a row key. If an older API response has no `dns_records`, show that DNS instructions are unavailable and refresh; do not fall back to `@`. Refreshing an existing registration uses its domain ID, not another create request. Only register domains the customer controls.
