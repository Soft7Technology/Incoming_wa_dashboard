# Simpleflow public website

Static landing page with an original SVG chat logo, privacy page and terms. No JavaScript, build dependencies, web fonts or tracking scripts. Source is in `public/`.

## Deployment state — 5 December 2026

Installed on Linux server `154.210.206.33` as Docker container `simpleflow-website`, bound only to `127.0.0.1:18080`. Host Nginx routes `simpleflow.in` and `www.simpleflow.in` to it on HTTPS, with HTTP redirected to HTTPS. Files: `/opt/simpleflow-website/releases/20261205`. Nginx config: `/etc/nginx/sites-available/simpleflow-website`.

The container has a 64 MB memory limit, a read-only filesystem with temporary Nginx runtime directories, health checks, bounded logs and automatic restart. Observed idle memory was approximately 8 MB. Existing API deployments were not changed.

**Public HTTPS is live.** Both domains now reach the landing-page container. A Let's Encrypt certificate covers simpleflow.in and www.simpleflow.in, expires 5 March 2027, and is managed by the active Certbot renewal timer. The previous HTTPS fallback to the dashboard was corrected by adding the dedicated TLS hostname route.

Cloudflare root A record must remain 154.210.206.33, with www pointing to simpleflow.in; remove the former Hostinger A record. Keep the API record unchanged. The pre-TLS Nginx configuration is backed up at /opt/simpleflow-website/releases/20261205/origin-before-tls.conf.

## Pages and Google setup

- Homepage: `https://simpleflow.in/`
- Privacy: `https://simpleflow.in/privacy` (`/privacy-url` redirects here)
- Terms: `https://simpleflow.in/terms`
- Logo: `/logo.svg`

Privacy and terms currently carry explicit draft banners. The app owner must confirm actual data-sharing practices, Limited Use commitments, retention details, operator identity and contact details before treating these as final policies. Google integration descriptions follow the repository's sign-in, selected-file Sheets and Contacts implementations; confirm which are enabled for the OAuth application being submitted. The dashboard link currently uses `https://app.soft7.in/auth`.

Use the same app name, homepage and privacy URL in Google Auth Platform Branding. Verify ownership in Google Search Console, add the required authorized domains, and retain the backend's exact OAuth callback URLs. A landing page does not itself complete Google OAuth scope verification.

Google requirements: https://developers.google.com/identity/protocols/oauth2/production-readiness/brand-verification

## Rebuild

```sh
docker build -t simpleflow-website:RELEASE .
```

Start a replacement with the same loopback port and runtime restrictions after retaining the prior container/image for rollback. Never replace backend containers to deploy this website.

Validation covers desktop/mobile rendering and HTTP checks for the homepage, privacy, terms, SVG, CSS, health and unknown-route 404 behavior. Public HTTPS homepage, privacy, terms and www checks returned 200; direct-origin TLS verification also passed.
