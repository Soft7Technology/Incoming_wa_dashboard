import { lookup } from 'dns';
import { Agent } from 'https';
import { isIP } from 'net';

export function webhookUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length > 500) throw new Error('Provide a public HTTPS webhook URL (maximum 500 characters)');
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('Invalid webhook URL'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || isIP(url.hostname.replace(/[\[\]]/g, '')) ||
      url.hostname === 'localhost' || !url.hostname.includes('.') || (url.port && url.port !== '443'))
    throw new Error('Webhook URL must use a public HTTPS hostname on port 443 without credentials or a fragment');
  return url.toString();
}

// Resolve and validate on the actual socket connection. Redirects/proxies are disabled by the sender.
export const webhookAgent = new Agent({ lookup: ((hostname: string, options: any, callback: any) => {
  lookup(hostname, { all: true, family: 4 }, (error, addresses) => {
    if (error) return callback(error);
    const publicV4 = (address: string) => {
      const [a, b, c] = address.split('.').map(Number);
      return isIP(address) === 4 && a !== 0 && a !== 10 && a !== 127 && a < 224 &&
        !(a === 100 && b >= 64 && b <= 127) && !(a === 169 && b === 254) &&
        !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) &&
        !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) && !(a === 203 && b === 0 && c === 113);
    };
    if (!addresses.length || addresses.some(item => !publicV4(item.address))) return callback(new Error('Webhook target must resolve to public IPv4 addresses'));
    if (options?.all) return callback(null, addresses);
    callback(null, addresses[0].address, 4);
  });
}) as any });
