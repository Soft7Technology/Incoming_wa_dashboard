# Simpleflow API hostname

Configured on 2026-12-04 on VPS 154.210.206.33. Public TLS terminates in host Nginx, not Kubernetes Ingress (no Ingress resources were present).

- Cloudflare DNS: proxied CNAME `api.simpleflow.in` to `hostapi.soft7.in`, configured by the domain owner.
- Nginx: `/etc/nginx/sites-available/simpleflow-api`, linked from `sites-enabled`, source in `deploy/nginx/simpleflow-api.conf`.
- Backend: `http://127.0.0.1:30500`, matching the existing hostapi API NodePort. Original Host and forwarding headers are preserved.
- TLS: Let's Encrypt certificate at `/etc/letsencrypt/live/api.simpleflow.in/fullchain.pem`; private key remains on the server. Initial expiry 2027-03-04.
- Renewal: existing `certbot.timer`, webroot `/var/www/letsencrypt`; deploy hook `/etc/letsencrypt/renewal-hooks/deploy/simpleflow-nginx-reload` validates and reloads Nginx after renewal. Keep HTTP ACME challenge access available through Cloudflare.
- Backup of pre-change Nginx sites: `/root/simpleflow-api-20261204/`.

Public `/health` returned HTTP 200 with `status: UP` and `database: Connected` on both API hostnames after the change. Direct-origin HTTPS certificate verification also passed. `certbot renew --cert-name api.simpleflow.in --dry-run --no-random-sleep-on-renew` succeeded, and the renewal reload hook was separately tested successfully. Existing hostapi routing and application deployments were not changed. Frontends can use `https://api.simpleflow.in/v1`; existing OAuth and webhook registrations remain unchanged.

The prior failure was an absent Nginx virtual host for api.simpleflow.in: requests fell through to the dashboard. A CNAME alone did not select the API virtual host.

Rollback: unlink only `/etc/nginx/sites-enabled/simpleflow-api`, run `nginx -t`, then `systemctl reload nginx`. This disables the new hostname route without modifying the hostapi route. Do not restore unrelated sites wholesale. Existing duplicate collabix server-name warnings predated this change.
