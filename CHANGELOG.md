# Changelog

All notable changes to the `lti-moodle-integration` package are documented here.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.5.1] - 2027-01-02

### Security

Dynamic Registration (only projects that turned it on with 1.4.0 or 1.5.0):

- Registering a known platform again can no longer change it. Before, anyone able to
  serve a file on an allowed origin could replace an active platform's key set address
  and sign in as any user. A registration with other addresses is now refused (409) and
  the stored platform is left as it was.
- An LMS can no longer register with the issuer or endpoints of another allowed LMS, or
  with the token audience of any other LMS the tool knows, including one added by hand.
- `autoActivate` no longer activates a new registration from the site of a known LMS when
  its issuer or addresses differ from those of the active platform, or when an admin
  deactivated it.

**If you turned Dynamic Registration on with 1.4.0 or 1.5.0**, check every platform in
your LTI platforms screen, above all its key set address, and remove any you don't know.
This update doesn't undo an earlier change.

LTI 1.1/1.0 launches:

- Legacy launch fields are still read from the form body only. OAuth 1.0a does
  not sign whether a parameter was in the URL or the body, so a launch that needs
  its query string to match the signature is refused if the query holds an LTI or
  OAuth field (`user_id`, `roles`, `lis_*`, `custom_*`, `oauth_*` and so on) that
  the body does not repeat with the same value.
- A legacy launch is refused when a query parameter differs from the signed copy
  in the form body.

### Changed

- Each entry in `allowedOrigins` / `LTI_DYNREG_ALLOWED_ORIGINS` now stands for one LMS.
  **If one LMS spreads its issuer and endpoints over several origins, group them** as a
  nested array, or joined with `+` in the env var. An LMS on one origin, such as a
  normal Moodle, needs no change, and platforms already registered keep working.

### Fixed

- LTI 1.1/1.0 launches whose URL has a query string (for example
  `/legacy/launch?unit=7`) are no longer refused with "Signature mismatch" when
  the platform signs the query parameters as OAuth 1.0a requires. Platforms that
  repeat the query parameters in the form body still work.
- The LTI 1.1/1.0 Content-Item return and Basic Outcomes requests now sign the
  query string of the platform's URL. Moodle's Content-Item return URL has one
  and Moodle checks it, so its signature could not match before. Requests to a
  URL without a query are unchanged. `signOAuth1` itself is unchanged.

## [1.5.0] - 2027-01-02

### Added

- Projects can run `ltijs` on Mongoose 9, which has the patched MongoDB driver, by
  adding an override. Nothing changes without one. See "MongoDB driver alerts" in
  `SECURITY.md`.
- A warning when the app and `ltijs` share a Mongoose connection, so `LTI_DB_URL` is
  ignored.

### Changed

- The optional `mongoose` dependency also accepts version 9. Projects that list
  `mongoose` themselves keep their version.

## [1.4.0] - 2027-01-02

### Added

- **One-link tool setup** (LTI Dynamic Registration): `dynamicRegistration` option or
  `LTI_DYNREG_ALLOWED_ORIGINS`. An LMS admin pastes `<mountPath>/register` and the
  tool and platform are registered with each other. Off by default; only LMSs on
  the allowed origins can register, and a new platform stays inactive until an
  app admin activates it (or `autoActivate` is set).
- The Vue and React platform screens mark inactive platforms and can activate or
  deactivate them.

## [1.3.1] - 2027-01-01

### Fixed

- The Vue and React launch screens now navigate to the `target` returned by
  `resolveLoginSession`; it was ignored before. Without a `target`, routing is
  unchanged.
- The launch screens now forward `preview=student` to `/session`, so manage-page
  preview links open a student session instead of the teacher's own. Previews
  route as a student and pass `preview=student` on to the page.
- The launch screens show the backend's error message instead of a generic HTTP
  status message.

Projects that copied the frontend source need to copy `api.ts` together with the
launch screen.

## [1.3.0] - 2026-10-30

### Security

- `GET /category/:categoryId/agents` now requires the launch's resource-link
  binding to be a category binding for that `categoryId` (403 otherwise).
  Previously any valid `ltik` could list any category's agents.

### Added

- **Student preview** (`learnerPreview` / `LTI_LEARNER_PREVIEW`):
  `/session?preview=student` lets a teacher open the activity as a student. It
  requires the teacher LTI role (403) and a tenant from the activity binding
  (400), calls `generateJwt(user, { preview: { role: 'student', tenantId } })`,
  and returns `previewRole: 'student'`. Manage-page preview links carry
  `preview=student`.
- `resolveLoginSession` context gains `binding`, `tenantSource`, `ags`
  (`lmsUserId`, `lineItem`, `lineItems`, `scopes`) and `preview`, so hosts with
  their own grade sync can record the launch's AGS endpoint.
- `/session` returns `tenantMode` when the adapter reports one.
- `teacherDeepLinkedLaunch: 'content'` opens a deep-linked activity's content
  for teachers instead of the manage page.
- `autoMapScope: 'teacher'` limits deep-linking auto-mapping to courses the
  teacher already teaches (admins: any), and never attaches the teacher to a
  mapped course they do not teach.
- `requireAdminTenantSelection`: multi-tenant admins skip auto-mapping and the
  picker data reports `tenantSelectionRequired`.
- `attachTeacherOnBrowse: false` stops the picker's course lists from attaching
  the teacher to a suggested course (submitting still attaches).
- `courseSuggestionLimit` and `grantTeacherTenantOnSession` options.
- Adapter: optional `assignmentLabel`, `extendPickerCourse()` (extra fields per
  picker course), and a `tenantId` argument to `getResourceById`.
- `LtiAssignment`: `source: 'general'`, `scorePolicy`, and `lineItemTag` to keep
  an existing line-item tag format. `LtiCategory`: `iconUrl`, `backgroundUrl`.
- `/deeplink/data` returns `isAdmin`, `tenantSelectionRequired` and
  `mappedTenantId`. `/deeplink/course/:id/assignments` passes adapter fields
  through and includes `id` alongside `_id`.
- `ltiHelpers.hasLearnerRoleFromLti()`.

### Changed

- `/session` auto-enrolls users holding the Learner role even when a teacher
  role wins, and looks courses up in the binding's or course map's tenant.
- `/deeplink/data` no longer suggests courses the teacher can already see,
  and only preselects the mapped course when the teacher can see it.
- Tenant is passed to category, course and resource lookups on deep-link
  submit and the manage page, and course maps keep their tenant.

## [1.2.1] - 2026-10-30

### Security

- Trailing-slash trimming no longer uses `/\/+$/`, which backtracks
  quadratically; one call site ran on the request `Host` header.
- The admin platform connection test only probes `http`/`https` URLs without
  embedded credentials.
- `drizzle-orm` optional dependency range raised to `^0.45.4` (SQL injection
  fix), and the lockfile refreshed so development and CI use patched
  `express`, `qs`, `body-parser`, `proxy-addr`, and `ip-address`.
- The Mongoose example adapter generates placeholder passwords with
  `crypto.randomBytes` instead of `Math.random`.
- CI runs with read-only repository permissions. `SECURITY.md` gains
  deployment hardening notes (rate limiting, admin routers, shared stores).

## [1.2.0] - 2026-10-30

### Fixed

- **AGS scores were posted for the wrong user.** The 1.3 grade link was keyed by
  and posted with the LIS `person_sourcedid`; AGS requires the LTI `sub`. The
  link now records `userId` (the `sub`) and is saved under the `sub` (plus the
  sourcedid for backward compatibility).
- **Deep-linked activities did not resolve on first launch.** The binding saved
  at deep-link time is keyed to the deep-linking request, not the activity's
  later resource link, and category custom params were never read. `onConnect`
  now resolves from the content item's custom params and copies the selection
  onto the real resource-link binding, so `/session` tenant resolution and
  auto-enrollment find it.

### Added

- **Graded assignment deep links**: new `'assignment'` binding type with
  optional adapter methods `listSelectableAssignments`,
  `getSelectableAssignment`, `getAssignmentById`; route
  `GET /deeplink/course/:courseId/assignments`; content items carry
  `<prefix>_assignment_id`, an availability window, and an AGS line item
  (`tag: '<prefix>:assignment:<id>'`). Vue and React pickers gain a
  "Graded assignment" option; launch views route `?assignmentId=`.
- **Production LTI 1.3 AGS** (replaces the prototype): `agsEnabled` /
  `LTI_AGS_ENABLED`; durable `LtiAgsSyncStore` (in-memory default, Mongoose
  model + store example) with idempotent per-user records, `latest` / `first` /
  `highest` score policies, scoreless `PendingManual` submissions, retry budget
  (`agsMaxAttempts`), atomic publish claims, `retryAgsScore()`; Moodle line-item
  recovery on 404 (list by resource link, match by tag/resourceId, create when
  the `lineitem` scope allows), score rescaling to the column maximum,
  derived `lineitems` endpoint, and descriptive HTTP errors.
- Auto-enrollment on `/session` also covers AGS gradebook launches (Moodle
  often omits the Learner role for users who also teach).

### Changed

- **Requires Node.js 22 or newer** (`engines.node` was `>=18`). Node 18 and 20
  have reached end-of-life.
- Copyright holder and package `author` changed to Dr. Carson Hung (`LICENSE`,
  `NOTICE`, `package.json`, README). The license remains Apache-2.0. `NOTICE`
  and the README now describe this as an independent community project used
  by HKU TALIC projects.

### Documentation

- README rewritten as a short overview with a quick start; detailed sections
  moved verbatim into `docs/` (`GETTING_STARTED`, `INSTALLATION`, `LOGIN_ONLY`,
  `GRADE_PASSBACK`, `REACT`, `SQL_DEPLOYMENTS`, `LEGACY_LTI11`, `BROKER`).
- New runnable example: `examples/login-only-express` (type-checked in CI).
- Added `CONTRIBUTING.md`, `SECURITY.md`, issue templates (bug, LMS
  compatibility), and a pull request template.

### Deprecated

- `agsPrototype` / `LTI_AGS_PROTOTYPE` — use `agsEnabled` / `LTI_AGS_ENABLED`.

## 1.1.0 - 2026-08-06

Pre-release history; 1.2.0 is the first public release.

### Added

- **Broker contract CI coverage**: Added callback validation for signature,
  audience, token type/version, original platform tuple, trusted Staff ID
  provenance, roles, strict course-label parsing, login/course modes, and
  atomic concurrent JTI consumption, plus typecheck/package gates.
- **Shared broker `ltik` client**: Exported the v2 `tt = broker.ltik`
  verifier, durable broker-consume helper, course/platform helpers, and
  fail-closed teacher-promotion evidence. Legacy v1 remains login-compatible.
- **Verified login-session resolution**: Added stable LTI platform subjects and
  platform tuples to user upserts, explicit trusted institutional-ID claim
  provenance, and an optional `resolveLoginSession` hook that can replace the
  JWT user and return a safe app-relative target plus serializable launch
  metadata.
- **Protocol-neutral content selection**: Added `onNormalizedLaunch` delegation
  across LTI 1.3 and 1.0a/1.1 plus `respondToDeepLinking()` so hosts can own
  launch routing and resource selection without handling signing credentials.
- **LTI 1.0a / 1.1 support (OAuth 1.0a)** — the provider can now be launched from
  older LMSs that speak LTI 1.0a / 1.1, alongside the existing 1.3 path. Off by
  default; enable with `legacyLti: true` (or `LTI_LEGACY_ENABLED=true`) and supply
  a `consumerStore` (resolves the shared secret by consumer key) plus a signing
  secret (`launchTicketSecret` / `LTI_LAUNCH_TICKET_SECRET`, falls back to the
  bind-token secret). Includes:
  - Hand-rolled OAuth 1.0a HMAC-SHA1 verification (`legacy/oauth1.ts`) with
    timestamp-window and nonce replay protection (`LtiNonceStore`, in-memory
    default via `createInMemoryNonceStore`).
  - A legacy router (`createLti11Router`) handling the signed form-POST launch,
    mapping params to the same normalized launch handler used by 1.3, and a
    short-lived signed **launch ticket** the SPA exchanges at the legacy
    `/session` endpoint (the 1.1 analogue of `ltik`). Frontend `LtiLaunchView.vue`
    / `LtiLaunch.tsx` now accept a `?ticket=` param.
  - **LTI 1.1 Content-Item deep linking** (`legacyDeepLinking` /
    `LTI_LEGACY_DEEP_LINKING`) — renders a picker and returns an OAuth 1.0a-signed
    auto-POST `ContentItemSelection` form to the LMS.
- **Grade passback**:
  - **LTI 1.1 Basic Outcomes** POX client (`legacy/outcomes.ts`):
    `replaceResult` / `readResult` / `deleteResult`, OAuth 1.0a-signed with
    `oauth_body_hash`.
  - **LTI 1.3 AGS prototype** (`grades/ags.ts`, experimental) behind
    `agsPrototype` / `LTI_AGS_PROTOTYPE`, built on ltijs's Grade service.
  - A unified host-callable `sendScore()` facade that dispatches to 1.1 Outcomes
    or 1.3 AGS based on the captured grade link, plus an `LtiGradeLinkStore`
    (in-memory default via `createInMemoryGradeLinkStore`) that records the
    outcome service URL / AGS endpoint at launch time.
- **Consumer credential admin** — `createLtiConsumerAdminRouter` (parallel to
  `createLtiAdminRouter`) for CRUD over OAuth 1.0a consumer key/secret pairs; the
  secret is write-only (accepted on create/update, never returned). Reference
  `LtiConsumerModel` / `LtiGradeLinkModel` Mongoose models and store examples.
- New public exports: `createLtiConsumerAdminRouter`, `createInMemoryNonceStore`,
  `createInMemoryGradeLinkStore`, `sendScore`, `handleNormalizedLaunch`, the
  OAuth 1.0a primitives, and the supporting types (`NormalizedLaunch`,
  `LtiConsumerStore`, `LtiNonceStore`, `LtiGradeLinkStore`, etc.).
- New env vars (see `.env.example`): `LTI_LEGACY_ENABLED`, `LTI_LEGACY_MOUNT`,
  `LTI_LEGACY_TIMESTAMP_WINDOW_S`, `LTI_LEGACY_NONCE_TTL_MS`,
  `LTI_LEGACY_DEEP_LINKING`, `LTI_LAUNCH_TICKET_SECRET`, `LTI_AGS_PROTOTYPE`.
- Packaging metadata so the module can be installed directly instead of only
  copied in: `files` whitelist, a `prepare` build hook (runs on `git`
  installs, `npm pack`, and `npm publish`), `repository` / `bugs` / `homepage`,
  and a `publishConfig.access: "restricted"` guard against accidental public
  publish.
- Subpath export `./frontend/*` (identity-mapped to the on-disk path) so
  consumers who `npm install` the package can import the raw Vue/React components
  (e.g. `lti-moodle-integration/frontend/src/views/LtiLaunchView.vue`) through
  their own bundler, in addition to the existing copy-in workflow.
- `LICENSE` (Apache-2.0) and `NOTICE` (attribution) files, Copyright 2026 HKU TALIC.
- README "Option C — Install as a package" section covering private-registry and
  git installs.
### Changed

- **Safer launch diagnostics**: Routine logs now report claim presence and keys;
  `LTI_DEBUG_CLAIMS` emits masked identity fingerprints, while raw PII requires
  `LTI_DEBUG_RAW_CLAIMS` and still redacts credentials.
- **Role inference**: Instructor, TeachingAssistant, Administrator, and
  ContentDeveloper roles now consistently receive teacher-level launch
  handling.
- `core.ts` launch handling was refactored into a protocol-agnostic
  `handleNormalizedLaunch` (in `launchHandler.ts`) shared by the 1.3 and 1.1
  paths; logging and bind-token helpers were extracted to `logger.ts` /
  `bindToken.ts`. No behavior change for existing 1.3 deployments.
- Licensed the package under `Apache-2.0` (was `UNLICENSED`) and removed
  `"private": true` so it can be installed/published; publishing stays gated
  behind `publishConfig.access: "restricted"`.

## 1.0.0

### Added

- Initial portable LTI 1.3 Provider module: `initLti`, `createLtiAdminRouter`,
  the `LtiAdapter` / `LtiLoginOnlyAdapter` adapter pattern, login-only /
  context-mapping / deep-linking connect modes, Mongoose + Drizzle reference
  adapters, and Vue 3 / React 18 frontend components sharing one
  framework-neutral `api.ts`.

[Unreleased]: https://github.com/carsonhung/lti-moodle-integration/compare/v1.5.1...HEAD
[1.5.1]: https://github.com/carsonhung/lti-moodle-integration/compare/v1.5.0...v1.5.1
[1.5.0]: https://github.com/carsonhung/lti-moodle-integration/compare/v1.4.0...v1.5.0
[1.4.0]: https://github.com/carsonhung/lti-moodle-integration/compare/v1.3.1...v1.4.0
[1.3.1]: https://github.com/carsonhung/lti-moodle-integration/compare/v1.3.0...v1.3.1
[1.3.0]: https://github.com/carsonhung/lti-moodle-integration/compare/v1.2.1...v1.3.0
[1.2.1]: https://github.com/carsonhung/lti-moodle-integration/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/carsonhung/lti-moodle-integration/releases/tag/v1.2.0
