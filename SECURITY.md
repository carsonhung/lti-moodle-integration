# Security policy

This module handles LMS launches, signed tokens, shared secrets, and grade
passback, so security reports are taken seriously.

## Reporting a vulnerability

Please report privately through GitHub:
**Security › Report a vulnerability** on
[the repository](https://github.com/carsonhung/lti-moodle-integration/security/advisories/new).
Don't open a public issue or pull request for a vulnerability.

Include the affected version, the configuration involved (LTI 1.3 or 1.1,
connect mode, enabled options), and steps or a proof of concept. You should get
an acknowledgement within a week. Once a fix is released, the advisory is
published with credit to you unless you prefer otherwise.

## Supported versions

Security fixes are made on the latest minor release. Upgrade to the newest
version before reporting, where possible.

## Hardening your deployment

- **Rate limiting** is the host application's job. Put a limiter such as
  [`express-rate-limit`](https://www.npmjs.com/package/express-rate-limit) (or
  your reverse proxy's) in front of the mount path, especially the public
  `/login`, `/launch`, and `/legacy/launch` routes and the `/session` bridges.
- **Admin routers** (`createLtiAdminRouter`, `createLtiConsumerAdminRouter`)
  must sit behind your admin authentication. The platform connection test makes
  outbound requests to the URLs an admin enters (only `http`/`https`, no embedded
  credentials), so don't expose it to untrusted users.
- **Dynamic Registration** (`dynamicRegistration`) is off by default. List only LMS
  origins you trust, set `toolBaseUrl`, and keep `autoActivate` off unless you have
  no admin screen: a registered platform can sign in any user by email. Group
  several origins into one entry only when they belong to the same LMS. Access logs
  of `/register` contain short-lived registration tokens.
- Replace the in-memory nonce, grade-link, and AGS sync stores with shared,
  durable ones when you run more than one instance.

## MongoDB driver alerts

`npm audit` reports a critical alert
([GHSA-qmhq-mh7j-xr7c](https://github.com/advisories/GHSA-qmhq-mh7j-xr7c)) in the
MongoDB driver that `ltijs` 5 installs. It only affects `mongodb+srv://` addresses.
Using a `mongodb://` address that lists the hosts avoids it. Projects that pass a
`dbPlugin` don't use this driver for LTI data.

To use the patched driver, use version 1.5.0 or later of this package and add an
override to **your project's** `package.json`. Earlier releases fail to connect with it.
The patched driver needs MongoDB server 4.4 or newer.

| Your project | Add to `package.json` |
| --- | --- |
| Doesn't list `mongoose` | `"overrides": { "mongoose": "^9.14.2" }` |
| Lists `mongoose` 8 | `"overrides": { "ltijs": { "mongoose": "^9.14.2" } }` |
| Lists `mongoose` 9 | `"overrides": { "mongoose": "$mongoose" }` |

Run `npm install`, then `npm ls mongoose` to check that `ltijs` has version 9. If
your project lists `mongoose` 8, your own copy stays on the older driver until you
upgrade it.

**If your project lists `mongoose` 9**, `ltijs` then shares your app's connection. If
your app connects first, LTI data goes to your app's database and `LTI_DB_URL` is
ignored; a warning is logged. If LTI data is in a different database now, existing
platform registrations would not be found, so move that data first or skip the override.

## Scope

In scope: launch and token validation, OAuth 1.0a verification and replay
protection, session bridging, deep-link response signing, grade passback, and
the admin routers. Misconfiguration of a host application or LMS is out of
scope, but reports that the docs encourage an unsafe setup are welcome.
