import { getDomain } from 'tldts';

/** Presentation only: never persist derived DNS instructions or replace provider proofs. */
export function withCompanyDomainDns<T extends Record<string, any>>(domain: T): T & Record<string, any>;
export function withCompanyDomainDns(domain: any): any {
  if (!domain) return domain;
  const hostname = String(domain.domain_name || domain.hostname || '').trim().toLowerCase().replace(/\.$/, '');
  if (!hostname) return domain;
  // This is the registrable DNS zone suggestion, not a claim about delegated DNS zones.
  const zone = getDomain(hostname, { allowPrivateDomains: true });
  const relative = (fqdn: string) => {
    const normalized = fqdn.replace(/\.$/, '').toLowerCase();
    if (zone && normalized === zone) return '@';
    return zone && normalized.endsWith('.' + zone) ? normalized.slice(0, -(zone.length + 1)) : fqdn;
  };
  const records: Array<Record<string, any>> = [{
    type: 'CNAME', purpose: 'routing', name: relative(hostname), fqdn: hostname,
    value: 'app.soft7.in',
  }];
  const addProof = (proof: any, purpose: string) => {
    if (!proof || String(proof.type).toLowerCase() !== 'txt' ||
        typeof proof.name !== 'string' || !proof.name || typeof proof.value !== 'string' || !proof.value) return;
    records.push({ type: 'TXT', purpose, name: relative(proof.name), fqdn: proof.name, value: proof.value });
  };
  // An explicitly empty refreshed value must take precedence over stale metadata.
  const ownership = domain.ownership_verification !== undefined
    ? domain.ownership_verification : domain.cloudflare_metadata?.ownership_verification;
  addProof(ownership, 'ownership');
  const ssl = domain.ssl_validation_records !== undefined ? domain.ssl_validation_records
    : domain.cloudflare_metadata?.ssl?.validation_records?.map((r: any) => ({ type: 'txt', name: r.txt_name, value: r.txt_value }));
  if (Array.isArray(ssl)) for (const record of ssl) addProof(record, 'ssl');
  return { ...domain, dns_zone: zone, dns_records: records,
    requires_apex_alias: zone === hostname };
}
