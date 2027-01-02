/**
 * LTI Core — Generic ltijs orchestration layer.
 *
 * Handles ltijs setup, OIDC login, normal launches (onConnect),
 * deep linking (onDeepLinking), session bridging, and platform registration.
 *
 * All project-specific operations (user resolution, course/resource queries,
 * mapping persistence, JWT generation) are delegated to the LtiAdapter.
 */

import express from 'express';
import type {
  LtiAdapter,
  LtiLoginOnlyAdapter,
  LtiInitOptions,
  LtiDeepLinkItem,
  LtiCourse,
  LtiUser,
  LtiBindingType,
  LtiTenantMode,
  LtiContextSnapshot,
  LtiConnectMode,
  NormalizedLaunch,
  LtiGradeLinkStore,
  LtiPlatformContext,
  LtiResourceBinding,
  LtiTenantSource,
  LtiAgsLaunchClaims,
} from './types';
import { logInfo, logWarn, logError } from './logger';
import {
  handleNormalizedLaunch,
  resolveOrProvisionCourseForContext,
  type NormalizedLaunchContext,
} from './launchHandler';
import {
  DEFAULT_LEGACY_MOUNT_SUBPATH,
  DEFAULT_LEGACY_TIMESTAMP_WINDOW_S,
  DEFAULT_LEGACY_NONCE_TTL_MS,
} from './constants';
import { createInMemoryNonceStore } from './legacy/nonceStore';
import { createInMemoryGradeLinkStore } from './stores/gradeLinkStore';
import { createLti11Router } from './legacy/lti11';
import { registerSendScore } from './grades/sendScore';
import {
  createDynamicRegistrationHandler,
  DEFAULT_DYNAMIC_REGISTRATION_ROUTE,
  normalizeAllowedOrigins,
} from './dynamicRegistration';
import {
  buildAgsLineItemPayload,
  extractAgsEndpoint,
  isAgsGradebookLaunch,
} from './grades/ags';
import { createAgsScoreSync, createInMemoryAgsSyncStore } from './grades/agsSync';
import {
  deepLinkBindingMatches,
  readDeepLinkSelection,
  type DeepLinkSelection,
} from './deepLinkSelection';
import {
  createDeepLinkResponseFacade,
  shouldRegisterDeepLinkHandler,
} from './deepLinkResponse';
import {
  resolveInstitutionalIdentity,
  resolveLtiLoginSession,
  serializePlatformId,
} from './loginSession';

// Integration flows the core supports. Kept local so the package stays portable;
// the app mirrors these in `shared/lti.ts`.
const LTI_CONNECT_MODES = {
  LOGIN_ONLY: 'login-only',
  CONTEXT_MAPPING: 'context-mapping',
  DEEP_LINKING: 'deep-linking',
} as const;
const ALL_LTI_CONNECT_MODES: LtiConnectMode[] = Object.values(LTI_CONNECT_MODES);
import {
  truthy,
  parseTokenMaxAgeSeconds,
  safeStr,
  getIssuerFromLtiToken,
  getClientIdFromLtiToken,
  getDeploymentIdFromLtiToken,
  getEmailFromLtiToken,
  getNameFromLtiToken,
  getSubjectFromLtiToken,
  getContextId,
  getResourceLinkId,
  getCustom,
  getToolBaseUrl,
  getFrontendBaseUrl,
  inferRoleFromLti,
  hasLearnerRoleFromLti,
  getExternalIdFromLti,
  getLisFromLti,
  guessLmsCourseIdentifiers,
  trimTrailingSlashes,
} from './helpers';
import { renderDeepLinkLauncher, renderTeacherManagePage } from './deepLinkingUI';

// ltijs is CommonJS-first; keep it simple and typed as any.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const lti: any = require('ltijs').Provider;

/** ltijs skips connecting when the app shares its copy of Mongoose and connected first. */
function isLtijsMongooseConnected(): boolean {
  try {
    const path = require.resolve('mongoose', { paths: [require.resolve('ltijs')] });
    return require(path).connection.readyState !== 0;
  } catch {
    return false;
  }
}

// ─── Logger (shared, graceful fallback to console) ───────────────────────────

export { setLtiLogger } from './logger';

function safeUrlHost(value: string): string {
  try {
    return new URL(value).host || '(unknown)';
  } catch {
    return '(invalid-url)';
  }
}

// ─── Bind tokens (context-mapping per-link grouping binding) ─────────────────
//
// Minted/verified in `bindToken.ts`; re-exported here so the public API surface
// (verifyBindToken / LtiBindTokenClaims) is unchanged. The host app calls
// verifyBindToken from its bind endpoint with the same bindTokenSecret.

export { verifyBindToken } from './bindToken';
export type { LtiBindTokenClaims } from './bindToken';

function rawLtiDiagnosticSnapshot(value: unknown): unknown {
  const seen = new WeakSet<object>();
  const credentialKey =
    /(?:authorization|cookie|secret|password|private.?key|access.?token|id.?token|ltik|nonce|state)/i;
  return JSON.parse(
    JSON.stringify(value, (key, item) => {
      if (key && credentialKey.test(key)) return '[REDACTED]';
      if (typeof item === 'bigint') return item.toString();
      if (typeof item === 'string') {
        return item.replace(
          /([?&](?:sesskey|session_?key|access_?token|id_?token|ltik|nonce|state|code)=)[^&#]*/gi,
          '$1[REDACTED]'
        );
      }
      if (typeof item === 'object' && item !== null) {
        if (seen.has(item)) return '[CIRCULAR]';
        seen.add(item);
      }
      return item;
    })
  );
}

/**
 * Log the full set of claims/items a platform (Moodle) sends in an LTI 1.3
 * launch. ltijs normalises the raw id_token into `token` (userInfo + platform-
 * Context) — we surface both a structured breakdown of the well-known claims
 * and, gated behind `LTI_DEBUG_CLAIMS=true`, the complete raw token JSON.
 *
 * `phase` identifies the call site (e.g. 'onConnect', '/session') so multiple
 * dumps in a single launch stay distinguishable in the log stream.
 */
function logLtiClaims(phase: string, token: any, res?: express.Response): void {
  const pc = token?.platformContext ?? {};
  const userInfo = token?.userInfo ?? {};
  const context = pc?.context ?? {};
  const lis = pc?.lis ?? {};
  const custom = res ? getCustom(res) : (pc?.custom ?? {});

  // The LTI 1.3 `context` claim is the course/section that launched the tool.
  // Moodle populates `id` (internal course id), `label` (short/course code),
  // `title` (full course name) and `type` (e.g. CourseOffering). We also pull
  // the LIS sourcedids and any course-flavoured custom params, plus the fuzzy
  // candidate identifiers the deep-link auto-mapper would try.
  logInfo(`[LTI] ${phase} — Moodle launch claims (structured)`, {
    platform: {
      hasIssuer: !!getIssuerFromLtiToken(token),
      hasClientId: !!getClientIdFromLtiToken(token),
      hasDeploymentId: !!getDeploymentIdFromLtiToken(token),
    },
    userClaims: {
      hasSubject: !!getSubjectFromLtiToken(token),
      hasName: !!getNameFromLtiToken(token),
      hasEmail: !!getEmailFromLtiToken(token),
    },
    inferredRole: res ? inferRoleFromLti(res) : '(no res)',
    rawRolesClaim: pc?.roles ?? token?.['https://purl.imsglobal.org/spec/lti/claim/roles'] ?? '(none)',
    contextClaims: {
      present: !!safeStr(context?.id),
      hasLabel: !!safeStr(context?.label),
      hasTitle: !!safeStr(context?.title),
      type: context?.type ?? '(none)',
    },
    lisClaims: {
      hasPersonSourcedId: !!safeStr(lis?.person_sourcedid),
      hasCourseSectionSourcedId: !!safeStr(lis?.course_section_sourcedid),
      hasCourseOfferingSourcedId: !!safeStr(lis?.course_offering_sourcedid),
    },
    customKeys: Object.keys(custom),
    userInfoKeys: Object.keys(userInfo),
    platformContextKeys: Object.keys(pc),
    tokenTopLevelKeys: Object.keys(token ?? {}),
  });

  if (truthy(process.env.LTI_DEBUG_CLAIMS)) {
    const masked = (value: unknown) => {
      const normalized = safeStr(value).trim();
      if (!normalized) return { present: false, length: 0 };
      return {
        present: true,
        length: normalized.length,
        numeric: /^\d+$/.test(normalized),
        fingerprint:
          normalized.length <= 4
            ? '*'.repeat(normalized.length)
            : `${normalized.slice(0, 2)}…${normalized.slice(-2)}`,
      };
    };
    logWarn(`[LTI] ${phase} — masked identity claim diagnostics`, {
      subject: masked(getSubjectFromLtiToken(token)),
      email: masked(getEmailFromLtiToken(token)),
      lisPersonSourcedId: masked(res ? getExternalIdFromLti(res) : ''),
      custom: Object.fromEntries(
        Object.entries(custom).map(([key, value]) => [key, masked(value)])
      ),
    });
  }
  if (truthy(process.env.LTI_DEBUG_RAW_CLAIMS)) {
    logWarn(`[LTI] ${phase} — RAW launch diagnostic; contains PII`, {
      token: rawLtiDiagnosticSnapshot(token),
      context: rawLtiDiagnosticSnapshot(res?.locals?.context ?? null),
    });
  }
}

function setNoStoreHeaders(res: express.Response): void {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
}

// Expose the underlying ltijs Provider so adminRouter.ts (and project code)
// can call lti.registerPlatform / lti.getAllPlatforms / etc.
export function getLtiProvider(): any {
  return lti;
}

/**
 * Build a normalised snapshot of the LMS course context from the launch token,
 * used to match or provision a platform course. Module-scoped so both the
 * context-mapping `onConnect` branch and the deep-link selection flow can reuse
 * it.
 */
function buildLtiContextSnapshot(res: express.Response): LtiContextSnapshot {
  const token: any = res.locals?.token;
  const ctx: any = res.locals?.context;
  const claim =
    token?.['https://purl.imsglobal.org/spec/lti/claim/context'] ||
    token?.platformContext?.context;
  const lis =
    ctx?.lis ||
    token?.platformContext?.lis ||
    token?.['https://purl.imsglobal.org/spec/lti/claim/lis'] ||
    token?.platformContext?.['https://purl.imsglobal.org/spec/lti/claim/lis'];
  const custom = getCustom(res);
  return {
    contextId: getContextId(res),
    label: safeStr(claim?.label || ctx?.context?.label) || undefined,
    title: safeStr(claim?.title || ctx?.context?.title) || undefined,
    type: Array.isArray(claim?.type) ? claim.type.map((t: unknown) => safeStr(t)) : undefined,
    lisCourseOfferingSourcedId: safeStr(lis?.course_offering_sourcedid) || undefined,
    lisCourseSectionSourcedId: safeStr(lis?.course_section_sourcedid) || undefined,
    customCourseId:
      safeStr(custom?.course_id || custom?.moodle_course_id || custom?.context_id || custom?.contextId) ||
      undefined,
    identifierCandidates: guessLmsCourseIdentifiers(res),
  };
}

function buildPlatformContext(token: any, res: express.Response): LtiPlatformContext {
  return {
    issuer: getIssuerFromLtiToken(token),
    clientId: getClientIdFromLtiToken(token),
    deploymentId: getDeploymentIdFromLtiToken(token),
    contextId: getContextId(res),
  };
}

function stringCustom(res: express.Response): Record<string, string> {
  return Object.fromEntries(
    Object.entries(getCustom(res))
      .map(([key, value]) => [key, safeStr(value).trim()])
      .filter(([, value]) => value)
  );
}

function buildNormalizedLaunch(
  token: any,
  res: express.Response,
  role: NormalizedLaunch['role'],
  email = getEmailFromLtiToken(token),
  institutionalIdClaim?: LtiInitOptions['institutionalIdClaim']
): NormalizedLaunch {
  const lis = getLisFromLti(res);
  const custom = getCustom(res);
  return {
    version: '1.3',
    email,
    name: getNameFromLtiToken(token) || email,
    role,
    platformSubject: getSubjectFromLtiToken(token) || undefined,
    externalId: getExternalIdFromLti(res) || undefined,
    institutionalIdentity: resolveInstitutionalIdentity(
      institutionalIdClaim,
      custom,
      lis?.person_sourcedid
    ),
    platform: buildPlatformContext(token, res),
    resourceLinkId: getResourceLinkId(res),
    custom: Object.fromEntries(
      Object.entries(custom)
        .map(([key, value]) => [key, safeStr(value).trim()])
        .filter(([, value]) => value)
    ),
    contextSnapshot: buildLtiContextSnapshot(res),
    lis: {
      personSourcedId: safeStr(lis?.person_sourcedid).trim() || undefined,
      courseOfferingSourcedId:
        safeStr(lis?.course_offering_sourcedid).trim() || undefined,
      courseSectionSourcedId:
        safeStr(lis?.course_section_sourcedid).trim() || undefined,
    },
  };
}

// `resolveOrProvisionCourseForContext` now lives in launchHandler.ts (shared by
// the 1.3 and 1.1 context-mapping flows) and is imported above.

// ─── initLti ─────────────────────────────────────────────────────────────────

export async function initLti(
  app: express.Express,
  adapter: LtiAdapter | LtiLoginOnlyAdapter,
  options?: LtiInitOptions
): Promise<void> {
  const opts = options ?? {};
  const institutionalIdClaim =
    opts.institutionalIdClaim ??
    (() => {
      const customKey = safeStr(process.env.LTI_INSTITUTIONAL_ID_CUSTOM_CLAIM).trim();
      if (customKey) return { source: 'custom' as const, key: customKey };
      return safeStr(process.env.LTI_INSTITUTIONAL_ID_SOURCE).trim().toLowerCase() ===
        'lis_person_sourcedid'
        ? ({ source: 'lis.person_sourcedid' } as const)
        : undefined;
    })();

  if (!truthy(process.env.LTI_ENABLED)) {
    logInfo('[LTI] Disabled (set LTI_ENABLED=true to enable)');
    return;
  }

  // Resolve the integration flow. `connectMode` is the source of truth; when it
  // is omitted we fall back to the legacy `skipDeepLinking` boolean so existing
  // deployments keep working (true -> login-only, false -> deep-linking).
  const legacySkip = opts.skipDeepLinking ?? truthy(process.env.LTI_SKIP_DEEP_LINKING);
  const rawConnectMode = String(opts.connectMode ?? process.env.LTI_CONNECT_MODE ?? '').trim();
  const connectMode: LtiConnectMode = ALL_LTI_CONNECT_MODES.includes(rawConnectMode as LtiConnectMode)
    ? (rawConnectMode as LtiConnectMode)
    : legacySkip
      ? LTI_CONNECT_MODES.LOGIN_ONLY
      : LTI_CONNECT_MODES.DEEP_LINKING;

  const isLoginOnly = connectMode === LTI_CONNECT_MODES.LOGIN_ONLY;
  const isContextMapping = connectMode === LTI_CONNECT_MODES.CONTEXT_MAPPING;
  const isDeepLinking = connectMode === LTI_CONNECT_MODES.DEEP_LINKING;
  const onNormalizedLaunch = opts.onNormalizedLaunch;

  // Deep-link routes (`/deeplink/*`, `/launch/manage`, `/category/*`) are only
  // registered in deep-linking mode. Login-only and context-mapping skip them.
  const skipDeepLinking = !isDeepLinking;
  // Flows that resolve a platform course from the launch (and so auto-enroll
  // students on the `/session` bridge).
  const resolvesCourse = isContextMapping || isDeepLinking;
  const fullAdapter = adapter as LtiAdapter;
  const loginAdapter = adapter as LtiLoginOnlyAdapter;

  const encryptionKey = opts.encryptionKey || String(process.env.LTI_ENCRYPTION_KEY ?? '').trim();
  if (!encryptionKey) {
    logWarn('[LTI] Missing LTI_ENCRYPTION_KEY; LTI will not start');
    return;
  }

  const dbUrl =
    opts.dbUrl ||
    String(process.env.LTI_DB_URL ?? '').trim() ||
    String(process.env.MONGO_URI ?? '').trim();
  if (!dbUrl && !opts.dbPlugin) {
    logWarn('[LTI] Missing LTI_DB_URL (or MONGO_URI); LTI will not start');
    return;
  }

  const mountPath = opts.mountPath || String(process.env.LTI_MOUNT_PATH ?? '/lti').trim() || '/lti';
  const appRoute =
    opts.appRoute || String(process.env.LTI_APP_ROUTE ?? '/launch').trim() || '/launch';
  const loginRoute =
    opts.loginRoute || String(process.env.LTI_LOGIN_ROUTE ?? '/login').trim() || '/login';
  const keysetRoute =
    opts.keysetRoute || String(process.env.LTI_KEYSET_ROUTE ?? '/keys').trim() || '/keys';

  const devMode =
    opts.devMode ?? (truthy(process.env.LTI_DEV_MODE) || process.env.NODE_ENV !== 'production');
  const ltiaas = opts.ltiaas ?? truthy(process.env.LTI_LTIAAS_MODE);
  const tokenMaxAge =
    opts.tokenMaxAge !== undefined
      ? opts.tokenMaxAge
      : (parseTokenMaxAgeSeconds(process.env.LTI_TOKEN_MAX_AGE_SECONDS) ?? 60);
  const cookiesSecure =
    opts.cookiesSecure ??
    (truthy(process.env.LTI_COOKIES_SECURE) || (process.env.NODE_ENV === 'production' && !devMode));
  const cookiesSameSite =
    opts.cookiesSameSite || String(process.env.LTI_COOKIES_SAMESITE ?? '').trim() || 'None';

  const launchDestination =
    opts.launchDestination ||
    (String(process.env.LTI_LAUNCH_DESTINATION ?? 'app')
      .trim()
      .toLowerCase() as 'embed' | 'app');
  const autoMapCourse =
    opts.autoMapCourse ??
    String(process.env.LTI_AUTO_MAP_COURSE ?? 'true')
      .trim()
      .toLowerCase() === 'true';
  const autoEnrollStudents =
    opts.autoEnrollStudents ?? truthy(process.env.LTI_AUTO_ENROLL_STUDENTS);
  const learnerPreview = opts.learnerPreview ?? truthy(process.env.LTI_LEARNER_PREVIEW);
  const teacherDeepLinkedLaunch = opts.teacherDeepLinkedLaunch ?? 'manage';
  const autoMapScope = opts.autoMapScope ?? 'any';
  const requireAdminTenantSelection = opts.requireAdminTenantSelection ?? false;
  const attachTeacherOnBrowse = opts.attachTeacherOnBrowse ?? true;
  const grantTeacherTenantOnSession = opts.grantTeacherTenantOnSession ?? true;
  const suggestedCourseLimit = opts.courseSuggestionLimit ?? 8;
  const allowedCourseLimit = opts.courseSuggestionLimit ?? 12;

  const prefix = adapter.customFieldPrefix;
  const launchRedirectPath = (opts.loginOnlyLaunchPath ?? '/lti/launch').trim() || '/lti/launch';

  // ── LTI 1.0a / 1.1 (legacy) + grade-link wiring ────────────────────────

  const legacyEnabled = opts.legacyLti ?? truthy(process.env.LTI_LEGACY_ENABLED);
  const legacyMountPath =
    (
      opts.legacyMountPath ||
      String(process.env.LTI_LEGACY_MOUNT ?? '').trim() ||
      DEFAULT_LEGACY_MOUNT_SUBPATH
    ).trim();
  const legacyTimestampWindowSeconds =
    opts.legacyTimestampWindowSeconds ??
    (Number(process.env.LTI_LEGACY_TIMESTAMP_WINDOW_S) || DEFAULT_LEGACY_TIMESTAMP_WINDOW_S);
  const legacyNonceTtlMs =
    opts.legacyNonceTtlMs ??
    (Number(process.env.LTI_LEGACY_NONCE_TTL_MS) || DEFAULT_LEGACY_NONCE_TTL_MS);
  const legacyDeepLinking = opts.legacyDeepLinking ?? truthy(process.env.LTI_LEGACY_DEEP_LINKING);
  const launchTicketSecret =
    opts.launchTicketSecret ||
    String(process.env.LTI_LAUNCH_TICKET_SECRET ?? '').trim() ||
    opts.bindTokenSecret ||
    '';
  const agsEnabled =
    opts.agsEnabled ??
    opts.agsPrototype ??
    (truthy(process.env.LTI_AGS_ENABLED) || truthy(process.env.LTI_AGS_PROTOTYPE));

  // Grade-link store (1.1 outcomes + 1.3 AGS). Defaults to in-memory.
  const gradeLinkStore: LtiGradeLinkStore = opts.gradeLinkStore ?? createInMemoryGradeLinkStore();

  // Capture the AGS endpoint claim from a 1.3 launch. Keyed by the LTI `sub`
  // (the id AGS scores must carry) and, for older hosts, the LIS sourcedid.
  const captureAgsGradeLink = async (token: any, res: express.Response): Promise<void> => {
    if (!agsEnabled) return;
    try {
      const endpoint = extractAgsEndpoint(token);
      const subject = getSubjectFromLtiToken(token);
      if (!endpoint || !subject) return;
      const base = {
        ...buildPlatformContext(token, res),
        resourceLinkId: getResourceLinkId(res),
        link: {
          protocol: '1.3' as const,
          userId: subject,
          lineItem: endpoint.lineItem,
          lineItems: endpoint.lineItems,
          scopes: endpoint.scopes,
        },
      };
      await gradeLinkStore.saveGradeLink({ ...base, userExternalId: subject });
      const externalId = getExternalIdFromLti(res);
      if (externalId && externalId !== subject) {
        await gradeLinkStore.saveGradeLink({ ...base, userExternalId: externalId });
      }
    } catch (e: any) {
      logWarn('[LTI] failed to capture AGS grade link (continuing)', { message: e?.message });
    }
  };

  const agsSync = createAgsScoreSync({
    store: opts.agsSyncStore ?? createInMemoryAgsSyncStore(),
    getProvider: () => lti,
    enabled: agsEnabled,
    maxAttempts: opts.agsMaxAttempts,
    onLineItemResolved: async (record, lineItemUrl, lineItemsEndpoint) => {
      await gradeLinkStore.saveGradeLink({
        issuer: record.issuer,
        clientId: record.clientId,
        deploymentId: record.deploymentId,
        contextId: record.contextId,
        resourceLinkId: record.resourceLinkId,
        userExternalId: record.lmsUserId,
        link: {
          protocol: '1.3',
          userId: record.lmsUserId,
          lineItem: lineItemUrl,
          lineItems: lineItemsEndpoint || record.lineItemsEndpoint,
          scopes: record.scopes,
        },
      });
    },
  });

  // Wire the host-callable sendScore() facade (1.1 outcomes / 1.3 AGS).
  registerSendScore({
    adapter,
    consumerStore: opts.consumerStore,
    gradeLinkStore,
    agsEnabled,
    agsSync,
  });

  // ── ltijs setup ──────────────────────────────────────────────────────

  // ltijs always sends these two options. MongoDB driver 4+ ignores them and
  // driver 7 rejects them; undefined works with both, so a project can override
  // ltijs's Mongoose with version 9 (see SECURITY.md).
  const dbConfig = opts.dbPlugin
    ? { plugin: opts.dbPlugin }
    : { url: dbUrl, connection: { useNewUrlParser: undefined, useUnifiedTopology: undefined } };
  if (!opts.dbPlugin && isLtijsMongooseConnected()) {
    logWarn(
      '[LTI] The app already connected the copy of Mongoose that ltijs uses, so LTI data goes to that database and LTI_DB_URL is ignored'
    );
  }

  lti.setup(encryptionKey, dbConfig, {
    appRoute,
    loginRoute,
    keysetRoute,
    tokenMaxAge,
    cookies: { secure: cookiesSecure, sameSite: cookiesSameSite },
    devMode,
    ltiaas,
  });

  const buildContentLaunchUrl = (
    frontend: string,
    selection: Partial<Pick<DeepLinkSelection, 'courseId' | 'resourceId' | 'categoryId' | 'assignmentId' | 'bindingType'>>,
    lock: boolean
  ): string | null => {
    const qs = new URLSearchParams();
    if (selection.bindingType === 'category' && selection.categoryId) {
      qs.set('categoryId', selection.categoryId);
    } else if (selection.bindingType === 'assignment' && selection.assignmentId) {
      qs.set('assignmentId', selection.assignmentId);
    } else if (selection.resourceId) {
      if (launchDestination !== 'app') {
        return `${frontend}/embed/${encodeURIComponent(selection.resourceId)}`;
      }
      qs.set('groupingId', selection.resourceId);
      qs.set('agentId', selection.resourceId);
      if (lock) qs.set('lock', '1');
    } else {
      return null;
    }
    qs.set('lti', '1');
    qs.set('embedded', '1');
    if (selection.courseId) qs.set('courseId', selection.courseId);
    return `${frontend}/lti/launch?${qs.toString()}`;
  };

  // Deep linking runs before the platform assigns the activity's resource link
  // id, so the binding saved at selection time does not match later launches.
  // Copy the content item's custom params onto this resource link so tenant
  // resolution and auto-enrollment on /session see the activity as configured.
  const adoptDeepLinkBinding = async (
    token: any,
    res: express.Response,
    selection: DeepLinkSelection,
    binding: LtiResourceBinding | null
  ): Promise<void> => {
    if (!selection.configured || !selection.bindingType) return;
    if (deepLinkBindingMatches(binding, selection)) return;

    const platform = buildPlatformContext(token, res);
    const resourceLinkId = getResourceLinkId(res);
    if (
      !platform.issuer ||
      !platform.clientId ||
      !platform.deploymentId ||
      !platform.contextId ||
      !resourceLinkId
    ) {
      return;
    }
    const email = getEmailFromLtiToken(token);
    if (!email) return;

    const user = await fullAdapter.upsertUser({
      email,
      name: getNameFromLtiToken(token) || email,
      role: inferRoleFromLti(res),
      platformSubject: getSubjectFromLtiToken(token) || undefined,
      platform,
      platformId: serializePlatformId(platform),
      externalId: getExternalIdFromLti(res) || undefined,
    });
    const course = await fullAdapter.getCourseById(selection.courseId);
    const tenantId = course?.tenantId;
    await fullAdapter.upsertResourceBinding({
      ...platform,
      resourceLinkId,
      courseId: selection.courseId,
      resourceId: selection.bindingType === 'agent' ? selection.resourceId : '',
      ...(selection.bindingType === 'category' ? { categoryId: selection.categoryId } : {}),
      ...(selection.bindingType === 'assignment' ? { assignmentId: selection.assignmentId } : {}),
      createdBy: user.id,
      bindingType: selection.bindingType,
      ...(tenantId ? { tenantId } : {}),
    });
    if (course) {
      await fullAdapter.upsertCourseMap({
        ...platform,
        courseId: course.id,
        createdBy: user.id,
        ...(tenantId ? { tenantId } : {}),
      });
    }
    logInfo('[LTI] adopted deep link selection onto resource link', {
      resourceLinkId,
      courseId: selection.courseId,
      bindingType: selection.bindingType,
    });
  };

  // ── onConnect — Normal launches ────────────────────────────────────

  lti.onConnect(async (token: any, req: express.Request, res: express.Response) => {
    try {
      // Dump everything Moodle sent in this launch (structured + optional raw).
      logLtiClaims('onConnect', token, res);

      const email = getEmailFromLtiToken(token);
      const ltiRole = inferRoleFromLti(res);
      const frontend = getFrontendBaseUrl(req, opts.frontendBaseUrl);

      // Capture the AGS grade link for this 1.3 launch (experimental prototype,
      // off unless agsPrototype is enabled). Done for every launch mode so a
      // later sendScore() can find the endpoint regardless of how the student
      // entered.
      await captureAgsGradeLink(token, res);

      if (onNormalizedLaunch) {
        const launch = buildNormalizedLaunch(token, res, ltiRole, email, institutionalIdClaim);
        return onNormalizedLaunch(launch, {
          req,
          res,
          version: '1.3',
          isDeepLinkingRequest: false,
          rawToken: token,
        });
      }

      // Login-only and context-mapping launches are handled by the shared,
      // protocol-agnostic normalized launch handler (also used by the 1.1
      // legacy path). Build a NormalizedLaunch from the ltijs token and
      // delegate. Deep-linking-mode launches fall through to the binding
      // resolution below.
      if (isLoginOnly || isContextMapping) {
        const launch = buildNormalizedLaunch(token, res, ltiRole, email, institutionalIdClaim);

        const launchCtx: NormalizedLaunchContext = {
          mode: isLoginOnly ? 'login-only' : 'context-mapping',
          autoMapCourse,
          bindTokenSecret: opts.bindTokenSecret,
          redirectToLaunch: (params) => {
            const qs = new URLSearchParams(params);
            qs.set('lti', '1');
            return lti.redirect(res, `${frontend}${launchRedirectPath}?${qs.toString()}`, {
              newResource: true,
            });
          },
          respondHtml: (html) => res.status(200).send(html),
        };

        return handleNormalizedLaunch(fullAdapter, launch, launchCtx);
      }

      const custom = getCustom(res);
      const deepLink = readDeepLinkSelection(custom, prefix);

      const issuer = getIssuerFromLtiToken(token);
      const clientId = getClientIdFromLtiToken(token);
      const deploymentId = getDeploymentIdFromLtiToken(token);
      const contextId = getContextId(res);
      const resourceLinkId = getResourceLinkId(res);

      logInfo('[LTI] onConnect — launch received', {
        email,
        role: ltiRole,
        issuer,
        clientId,
        deploymentId,
        contextId,
        resourceLinkId,
        deepLinkConfigured: deepLink.configured,
        deepLinkBindingType: deepLink.bindingType || '(none)',
        customKeys: Object.keys(custom),
      });

      const bindingKey = { issuer, clientId, deploymentId, contextId, resourceLinkId };
      let binding = await fullAdapter.findResourceBinding(bindingKey);
      // Activities placed by deep linking carry their configuration in custom
      // params, which win over a stale binding. Older activities (no custom
      // params) keep the resource-link binding as the source of truth.
      if (deepLink.configured && !deepLinkBindingMatches(binding, deepLink)) {
        try {
          await adoptDeepLinkBinding(token, res, deepLink, binding);
          binding = await fullAdapter.findResourceBinding(bindingKey);
        } catch (adoptError: any) {
          logWarn('[LTI] onConnect — failed to adopt deep link binding (continuing)', {
            message: adoptError?.message,
          });
        }
      }

      const selection =
        deepLink.configured || !binding
          ? deepLink
          : {
              courseId: binding.courseId,
              resourceId: binding.resourceId,
              categoryId: binding.categoryId,
              assignmentId: binding.assignmentId,
              bindingType: binding.bindingType || (binding.resourceId ? 'agent' : undefined),
            };
      const resolvedResourceId = selection.resourceId || '';
      const resolvedCourseId = selection.courseId || '';

      logInfo('[LTI] onConnect — resolution', {
        bindingFound: !!binding,
        bindingType: selection.bindingType || '(none)',
        resolvedResourceId: resolvedResourceId || '(none)',
        resolvedCourseId: resolvedCourseId || '(none)',
        resolvedFrom: deepLink.configured ? 'deeplink' : binding ? 'binding' : 'none',
      });

      const teacherOpensContent = teacherDeepLinkedLaunch === 'content' && deepLink.configured;
      if (ltiRole === 'teacher' && !teacherOpensContent) {
        if (opts.teacherLaunchUrl && resolvedResourceId && resolvedCourseId) {
          const teacherUrl = opts.teacherLaunchUrl
            .replace('{courseId}', encodeURIComponent(resolvedCourseId))
            .replace('{resourceId}', encodeURIComponent(resolvedResourceId));
          logInfo('[LTI] onConnect — teacher redirect to teacherLaunchUrl', {
            email,
            teacherUrl,
          });
          return lti.redirect(res, teacherUrl, { newResource: true });
        }
        logInfo('[LTI] onConnect — teacher redirect to management page', {
          email,
          configured: !!(resolvedResourceId && resolvedCourseId),
        });
        return lti.redirect(res, `${mountPath}/launch/manage`, { newResource: true });
      }

      const target = buildContentLaunchUrl(frontend, selection, ltiRole === 'student');
      if (!target) {
        logWarn('[LTI] onConnect — no resource resolved, showing "not configured"', {
          email,
          role: ltiRole,
          contextId,
          resourceLinkId,
        });
        return res
          .status(200)
          .send(
            '<div style="font-family:system-ui;padding:24px;">This activity is not configured yet. Ask your teacher to set it up (Deep Linking).</div>'
          );
      }

      logInfo('[LTI] onConnect — redirect to content', {
        email,
        role: ltiRole,
        target,
        bindingType: selection.bindingType || '(none)',
        courseId: resolvedCourseId,
      });
      return lti.redirect(res, target, { newResource: true });
    } catch (e: any) {
      logError('[LTI] onConnect failed', { message: e?.message, stack: e?.stack });
      return res
        .status(200)
        .send(
          '<div style="font-family:system-ui;padding:24px;">LTI launch error. Please try again later.</div>'
        );
    }
  });

  // ── Session bridge — Exchange ltik for app JWT ─────────────────────

  lti.app.get('/session', async (req: express.Request, res: express.Response) => {
    try {
      const token = res.locals?.token;
      if (!token) {
        logWarn('[LTI] /session — missing LTI token');
        return res.status(401).json({ success: false, message: 'Missing LTI token' });
      }

      // Dump everything Moodle sent for this session bridge (structured + optional raw).
      logLtiClaims('/session', token, res);

      const email = getEmailFromLtiToken(token);
      if (!email) {
        logWarn('[LTI] /session — no email in LTI token', {
          hasUserInfo: !!token?.userInfo,
        });
        return res.status(400).json({
          success: false,
          message:
            'LTI launch did not include an email. Configure the LMS to send user email in LTI 1.3 launches.',
        });
      }

      const role = inferRoleFromLti(res);
      const name = getNameFromLtiToken(token) || email;
      const externalId = getExternalIdFromLti(res);
      const platformSubject = getSubjectFromLtiToken(token) || undefined;
      const platform = buildPlatformContext(token, res);
      const platformId = serializePlatformId(platform);
      const institutionalIdentity = resolveInstitutionalIdentity(
        institutionalIdClaim,
        getCustom(res),
        getLisFromLti(res)?.person_sourcedid
      );
      const previewRequested =
        learnerPreview && String(req.query?.preview ?? '').trim() === 'student';

      if (previewRequested && role !== 'teacher') {
        return res.status(403).json({
          success: false,
          message: 'Student preview is only available from an instructor LTI launch.',
        });
      }

      logInfo('[LTI] /session — bridge request', {
        role,
        hasEmail: true,
        hasPlatformSubject: !!platformSubject,
        hasExternalId: !!externalId,
        institutionalIdSource: institutionalIdentity?.source ?? '(none)',
        preview: previewRequested,
      });

      let user = await loginAdapter.upsertUser({
        email,
        name,
        role,
        platformSubject,
        platform,
        platformId,
        externalId,
        institutionalId: institutionalIdentity?.value,
        institutionalIdTrusted: !!institutionalIdentity,
        institutionalIdSource: institutionalIdentity?.source,
      });

      const resourceLinkId = getResourceLinkId(res);
      const hasBindingKey = !!(
        platform.issuer &&
        platform.clientId &&
        platform.deploymentId &&
        platform.contextId &&
        resourceLinkId
      );
      const binding =
        resolvesCourse && hasBindingKey
          ? await fullAdapter.findResourceBinding({ ...platform, resourceLinkId })
          : null;

      const agsEndpoint =
        extractAgsEndpoint(token) ?? extractAgsEndpoint({ platformContext: res.locals?.context });
      const agsClaims: LtiAgsLaunchClaims | undefined =
        agsEndpoint && platformSubject
          ? {
              lmsUserId: platformSubject,
              lineItem: agsEndpoint.lineItem,
              lineItems: agsEndpoint.lineItems,
              scopes: agsEndpoint.scopes,
            }
          : undefined;

      // Moodle often omits Learner for users who also teach; a launch carrying a
      // line item and the score scope still expects a grade for this user.
      const agsGradebookLaunch = agsEnabled && isAgsGradebookLaunch(agsEndpoint);
      const learnerLaunch = role === 'student' || hasLearnerRoleFromLti(res);
      if (resolvesCourse && autoEnrollStudents && (learnerLaunch || agsGradebookLaunch)) {
        const custom = getCustom(res);

        let courseId = safeStr(
          custom?.[`${prefix}_course_id`] || custom?.courseId
        ).trim();
        let courseTenant: string | undefined =
          binding && binding.courseId === courseId ? binding.tenantId : undefined;
        let courseIdSource: string = courseId ? 'custom' : 'none';

        if (!courseId && platform.issuer && platform.clientId && platform.deploymentId && platform.contextId) {
          const mapped = await fullAdapter.findCourseMap(platform);
          if (mapped) {
            courseId = mapped.courseId;
            courseTenant = mapped.tenantId;
            courseIdSource = 'courseMap';
          }
        }
        if (!courseId && binding) {
          courseId = binding.courseId;
          courseTenant = binding.tenantId;
          courseIdSource = 'binding';
        }

        if (!courseId) {
          logWarn('[LTI] Auto-enroll enabled but no course mapping found for learner launch', {
            ...platform,
            resourceLinkId,
            agsGradebookLaunch,
          });
        } else {
          try {
            const course = await fullAdapter.getCourseById(courseId, courseTenant);
            if (!course) {
              logWarn('[LTI] Auto-enroll: course not found', { courseId, courseIdSource });
            } else {
              await fullAdapter.ensureStudentInCourse(course, user);
              logInfo('[LTI] Auto-enrolled learner into course', {
                userId: user.id,
                courseId,
                courseIdSource,
                agsGradebookLaunch,
                learner: hasLearnerRoleFromLti(res),
              });
            }
          } catch (e: any) {
            logWarn('[LTI] Auto-enroll failed (continuing)', {
              courseId,
              courseIdSource,
              message: e?.message,
            });
          }
        }
      }

      let tenant: string | undefined;
      let tenantSource: LtiTenantSource = 'none';

      if (!skipDeepLinking && binding) {
        if (binding.tenantId) {
          tenant = binding.tenantId;
          tenantSource = 'binding';
        } else {
          const resolved = await fullAdapter.resolveTenantFromBinding(binding);
          if (resolved) {
            tenant = resolved;
            tenantSource = 'agent-backfill';
          }
        }
      }
      const bindingTenant =
        tenantSource === 'binding' || tenantSource === 'agent-backfill' ? tenant : undefined;

      if (!tenant) {
        const fallback = loginAdapter.resolveEffectiveTenant();
        if (fallback) {
          tenant = fallback;
          tenantSource = 'default';
        }
      }

      logInfo('[LTI] Session tenant resolved', {
        tenantId: tenant || '(none)',
        tenantSource,
        userId: user.id,
        email,
        role,
        learner: hasLearnerRoleFromLti(res),
        agsGradebookLaunch,
      });

      if (previewRequested && !bindingTenant) {
        return res.status(400).json({
          success: false,
          message: 'Student preview requires a tenant-scoped LTI binding.',
        });
      }

      if (
        grantTeacherTenantOnSession &&
        bindingTenant &&
        role === 'teacher' &&
        user.roles?.includes('teacher')
      ) {
        await fullAdapter.grantTeacherTenantAccess(user, bindingTenant);
      }

      const lis = getLisFromLti(res);
      const contextSnapshot = buildLtiContextSnapshot(res);
      const sessionResolution = await resolveLtiLoginSession(opts.resolveLoginSession, {
        version: '1.3',
        role,
        user,
        identity: {
          email,
          name,
          role,
          platformSubject,
          platform,
          platformId,
          externalId: externalId || undefined,
          institutionalIdentity,
        },
        contextSnapshot,
        lis: {
          personSourcedId: safeStr(lis?.person_sourcedid).trim() || undefined,
          courseOfferingSourcedId:
            safeStr(lis?.course_offering_sourcedid).trim() || undefined,
          courseSectionSourcedId:
            safeStr(lis?.course_section_sourcedid).trim() || undefined,
        },
        custom: stringCustom(res),
        courseHints: contextSnapshot.identifierCandidates,
        resourceLinkId,
        tenant,
        tenantSource,
        ...(binding ? { binding } : {}),
        ...(agsClaims ? { ags: agsClaims } : {}),
        preview: previewRequested,
      });
      user = sessionResolution.user;
      const jwt = loginAdapter.generateJwt(
        user,
        previewRequested && bindingTenant
          ? { preview: { role: 'student', tenantId: bindingTenant } }
          : undefined
      );
      const tenantMode = fullAdapter.getTenantMode?.();

      return res.status(200).json({
        success: true,
        token: jwt.token,
        expiresIn: jwt.expiresIn,
        role,
        tenant,
        ...(tenantMode ? { tenantMode } : {}),
        ...(previewRequested ? { previewRole: 'student' } : {}),
        ...(sessionResolution.target ? { target: sessionResolution.target } : {}),
        ...(sessionResolution.launchMetadata
          ? { launchMetadata: sessionResolution.launchMetadata }
          : {}),
      });
    } catch (e: any) {
      logError('[LTI] /session failed', { message: e?.message, stack: e?.stack });
      return res.status(500).json({ success: false, message: 'LTI session bridge failed' });
    }
  });

  // ── onDeepLinking — Teacher configuring the activity ───────────────

  if (shouldRegisterDeepLinkHandler(connectMode, !!onNormalizedLaunch)) {
    lti.onDeepLinking(async (token: any, req: express.Request, res: express.Response) => {
      try {
        const email = getEmailFromLtiToken(token);
        const role = inferRoleFromLti(res);
        const contextId = getContextId(res);
        const deepLinkSettings =
          token?.platformContext?.deepLinkingSettings ??
          res.locals?.token?.platformContext?.deepLinkingSettings;

        if (onNormalizedLaunch) {
          const returnUrl = safeStr(deepLinkSettings?.deep_link_return_url);
          const deepLinking = returnUrl
            ? createDeepLinkResponseFacade({
                version: '1.3',
                returnUrl,
                respond: async (items, responseOptions) =>
                  lti.DeepLinking.createDeepLinkingForm(
                    res.locals?.token ?? token,
                    items,
                    responseOptions
                  ),
              })
            : undefined;
          return onNormalizedLaunch(
            buildNormalizedLaunch(token, res, role, email, institutionalIdClaim),
            {
              req,
              res,
              version: '1.3',
              isDeepLinkingRequest: true,
              deepLinking,
              rawToken: token,
            }
          );
        }

        logInfo('[LTI] onDeepLinking — teacher configuring activity', {
          role,
          contextId,
          hasDeepLinkSettings: !!deepLinkSettings,
          hasReturnUrl: !!deepLinkSettings?.deep_link_return_url,
          redirectTo: `${mountPath}/deeplink?debug=1`,
        });
        return lti.redirect(res, `${mountPath}/deeplink?debug=1`);
      } catch (e: any) {
        logError('[LTI] onDeepLinking failed', { message: e?.message, stack: e?.stack });
        return res
          .status(200)
          .send(
            '<div style="font-family:system-ui;padding:24px;">LTI deep linking error. Please try again later.</div>'
          );
      }
    });
  }

  // ── Built-in deep-linking surfaces (deep-linking mode only) ─────────

  if (!skipDeepLinking) {
    const adapter: LtiAdapter = fullAdapter;

  // ── Deep link launcher (shown in the Moodle iframe) ────────────────

  lti.app.get('/deeplink/launcher', async (req: express.Request, res: express.Response) => {
    setNoStoreHeaders(res);
    const ltik = String(req.query?.ltik ?? '').trim();
    const deepLinkUrl = `${mountPath}/deeplink/popup?ltik=${encodeURIComponent(ltik)}`;
    const submitUrl = `${mountPath}/deeplink/submit?ltik=${encodeURIComponent(ltik)}`;
    logInfo('[LTI] /deeplink/launcher — rendering launcher page', {
      hasLtik: !!ltik,
      deepLinkUrl,
      submitUrl,
    });
    return res.status(200).send(
      renderDeepLinkLauncher({
        title: adapter.deepLinkPageTitle,
        deepLinkUrl,
        submitUrl,
      })
    );
  });

  // ── Deep link selection data ───────────────────────────────────────

  interface DeepLinkPickerCourse {
    _id: string;
    course_id?: string;
    name: string;
    code: string;
    semester: string;
    year: string;
    section?: string;
    tenantId?: string;
    [extra: string]: unknown;
  }

  interface DeepLinkSelectionData {
    title: string;
    resourceLabel: string;
    email?: string;
    tenantMode?: LtiTenantMode;
    isAdmin?: boolean;
    /** Multi-tenant admin without a course map: the picker must ask for a tenant. */
    tenantSelectionRequired?: boolean;
    /** Tenant of the mapped course, when the teacher can see that course. */
    mappedTenantId?: string;
    courses: DeepLinkPickerCourse[];
    suggestedCourses?: DeepLinkPickerCourse[];
    preselectedCourseId?: string;
    lmsContext?: LtiContextSnapshot;
    provision?: { courseId: string; created: boolean; needsConfirmation: boolean };
    error?: string;
  }

  const gatherDeepLinkData = async (
    req: express.Request,
    res: express.Response
  ): Promise<DeepLinkSelectionData> => {
    const token = res.locals?.token;
    const email = getEmailFromLtiToken(token);
    const role = inferRoleFromLti(res);
    const name = getNameFromLtiToken(token) || email;
    const externalId = getExternalIdFromLti(res);

    logInfo('[LTI] deeplink selection — loading', {
      email,
      role,
      name,
      externalId: externalId || '(none)',
    });

    const teacher = await adapter.resolveOrProvisionTeacher(email, name, role, externalId);

    if (!teacher) {
      logWarn('[LTI] deeplink selection — teacher not resolved', {
        email,
        role,
        reason: email ? 'not authorized' : 'missing email',
      });
      return {
        title: adapter.deepLinkPageTitle,
        resourceLabel: adapter.resourceLabel,
        email,
        courses: [],
        error: email
          ? 'Not authorized to configure this activity. (LMS role must be Instructor; teacher/admin account required.)'
          : 'Missing email in LTI launch; cannot map to an account.',
      };
    }

    logInfo('[LTI] deeplink selection — teacher resolved', {
      teacherId: teacher.id,
      email,
      isAdmin: teacher.roles?.includes('admin'),
    });

    const issuer = getIssuerFromLtiToken(token);
    const clientId = getClientIdFromLtiToken(token);
    const deploymentId = getDeploymentIdFromLtiToken(token);
    const contextId = getContextId(res);
    const isAdminUser = teacher.roles?.includes('admin') === true;
    const tenantMode = adapter.getTenantMode ? adapter.getTenantMode() : undefined;
    const tenantSelectionRequired =
      requireAdminTenantSelection && tenantMode === 'multi' && isAdminUser;

    // Match or provision the platform course for this Moodle context (shared
    // with the context-mapping launch flow), persisting the course map.
    const resolved = await resolveOrProvisionCourseForContext(
      adapter,
      buildLtiContextSnapshot(res),
      teacher,
      {
        issuer,
        clientId,
        deploymentId,
        contextId,
        autoMapCourse: autoMapCourse && !tenantSelectionRequired,
        autoMapScope,
      }
    );
    const finalMap = resolved ? { courseId: resolved.courseId, tenantId: resolved.tenantId } : null;
    const lmsContext = buildLtiContextSnapshot(res);
    const provisionMeta: DeepLinkSelectionData['provision'] = resolved?.created
      ? { courseId: resolved.courseId, created: true, needsConfirmation: true }
      : undefined;

    const courses = await adapter.listCoursesForTeacher(teacher);
    const visibleCourseIds = new Set(courses.map((c) => c.id));
    const mappedCourseVisible = !!finalMap && visibleCourseIds.has(finalMap.courseId);

    const suggestedCoursesRaw = mappedCourseVisible
      ? []
      : (await adapter.suggestCourses(guessLmsCourseIdentifiers(res), suggestedCourseLimit)).filter(
          (c) => !visibleCourseIds.has(c.id)
        );
    const suggestedCourseIds = new Set(suggestedCoursesRaw.map((c) => c.id));

    const requestedCourseId = String(req.query.courseId ?? '').trim();
    const requestedCourseOk =
      !!requestedCourseId &&
      (visibleCourseIds.has(requestedCourseId) || suggestedCourseIds.has(requestedCourseId));

    const mapCourse = (c: LtiCourse, suggested: boolean): DeepLinkPickerCourse => ({
      ...(adapter.extendPickerCourse?.(c, { teacher, suggested }) ?? {}),
      _id: c.id,
      course_id: c.courseId,
      name: c.name,
      code: c.code || '',
      semester: c.semester || '',
      year: c.year || '',
      section: c.section,
      tenantId: c.tenantId,
    });

    const preselectedCourseId = requestedCourseOk
      ? requestedCourseId
      : mappedCourseVisible
        ? finalMap!.courseId
        : undefined;

    logInfo('[LTI] deeplink selection — data gathered', {
      teacherId: teacher.id,
      courseCount: courses.length,
      suggestedCount: suggestedCoursesRaw.length,
      preselectedCourseId: preselectedCourseId || '(none)',
      tenantSelectionRequired,
    });

    return {
      title: adapter.deepLinkPageTitle,
      resourceLabel: adapter.resourceLabel,
      email,
      tenantMode,
      isAdmin: isAdminUser,
      tenantSelectionRequired,
      mappedTenantId: mappedCourseVisible ? finalMap?.tenantId : undefined,
      courses: courses.map((c) => mapCourse(c, false)),
      suggestedCourses: suggestedCoursesRaw.length
        ? suggestedCoursesRaw.map((c) => mapCourse(c, true))
        : undefined,
      preselectedCourseId,
      lmsContext,
      provision: provisionMeta,
    };
  };

  // A teacher may pick a course they teach, any course (admins), or one of the
  // courses suggested from the launch's LMS identifiers.
  const resolvePickerCourse = async (
    teacher: LtiUser,
    courseId: string,
    res: express.Response,
    attach: boolean
  ): Promise<{ course: LtiCourse | null; source: string }> => {
    const owned = await adapter.getCourseForTeacher(teacher, courseId);
    if (owned) return { course: owned, source: 'teacher-owned' };
    if (teacher.roles?.includes('admin')) {
      const course = await adapter.getCourseById(courseId);
      return { course, source: course ? 'admin-lookup' : 'none' };
    }
    const suggested = await adapter.suggestCourses(guessLmsCourseIdentifiers(res), allowedCourseLimit);
    if (!suggested.some((c) => c.id === courseId)) return { course: null, source: 'none' };
    const course = await adapter.getCourseById(courseId);
    if (course && attach) await adapter.ensureTeacherInCourse(course, teacher);
    return { course, source: course ? 'suggested-match' : 'none' };
  };

  lti.app.get('/deeplink/data', async (req: express.Request, res: express.Response) => {
    setNoStoreHeaders(res);
    try {
      const data = await gatherDeepLinkData(req, res);
      return res.json({ success: true, data });
    } catch (e: any) {
      logError('[LTI] /deeplink/data failed', { message: e?.message, stack: e?.stack });
      return res.status(500).json({ success: false, error: 'Failed to load deep link data.' });
    }
  });

  // Redirect to the Vue frontend for deep link selection.
  // The frontend uses HTML5 history mode, so the path is /lti/deeplink (no #/ prefix).
  // Query params are appended manually to avoid URL() placing them before a hash fragment.
  lti.app.get('/deeplink', async (req: express.Request, res: express.Response) => {
    setNoStoreHeaders(res);
    const ltik = String(req.query?.ltik ?? '').trim();
    const frontend = getFrontendBaseUrl(req, opts.frontendBaseUrl);
    const createdAgentId = String(req.query?.createdAgentId ?? '').trim();
    const qs = new URLSearchParams();
    if (ltik) qs.set('ltik', ltik);
    if (createdAgentId) qs.set('createdAgentId', createdAgentId);
    const qsStr = qs.toString();
    const vueUrl = `${frontend}/lti/deeplink${qsStr ? `?${qsStr}` : ''}`;
    return res.redirect(vueUrl);
  });

  lti.app.get('/deeplink/popup', async (req: express.Request, res: express.Response) => {
    setNoStoreHeaders(res);
    const ltik = String(req.query?.ltik ?? '').trim();
    const frontend = getFrontendBaseUrl(req, opts.frontendBaseUrl);
    const qs = new URLSearchParams();
    if (ltik) qs.set('ltik', ltik);
    qs.set('popup', '1');
    const vueUrl = `${frontend}/lti/deeplink?${qs.toString()}`;
    return res.redirect(vueUrl);
  });

  lti.app.post(
    '/deeplink/diag',
    express.json({ limit: '64kb' }),
    async (req: express.Request, res: express.Response) => {
      const token = res.locals?.token;
      const email = getEmailFromLtiToken(token);
      const payload = req.body ?? {};
      logInfo('[LTI] /deeplink/diag — browser event', {
        email: email || '(unknown)',
        event: String(payload.event ?? '(none)'),
        data: payload.data ?? null,
        href: String(payload.href ?? '(none)'),
        top: Boolean(payload.top),
        ts: Number(payload.ts ?? 0),
      });
      return res.status(204).end();
    }
  );

  // ── Deep link: load resources for a course ─────────────────────────

  lti.app.get(
    '/deeplink/course/:courseId/agents',
    async (req: express.Request, res: express.Response) => {
      const email = getEmailFromLtiToken(res.locals?.token);
      const role = inferRoleFromLti(res);
      const name = getNameFromLtiToken(res.locals?.token) || email;
      const externalId = getExternalIdFromLti(res);
      const courseId = String(req.params.courseId ?? '').trim();
      const q = String((req.query as any)?.q ?? '').trim();

      logInfo('[LTI] /deeplink/course/:courseId/agents — loading agents', {
        email,
        role,
        courseId,
        query: q || '(none)',
      });

      const teacher = await adapter.resolveOrProvisionTeacher(email, name, role, externalId);
      if (!teacher) {
        logWarn('[LTI] /deeplink/course/:courseId/agents — teacher not resolved', {
          email,
          role,
        });
        return res.status(403).json({ status: 'fail', message: 'Not authorized' });
      }

      const { course, source: courseSource } = await resolvePickerCourse(
        teacher,
        courseId,
        res,
        attachTeacherOnBrowse
      );

      if (!course) {
        logWarn('[LTI] /deeplink/course/:courseId/agents — course not found', {
          email,
          courseId,
          teacherId: teacher.id,
        });
        return res.status(404).json({ status: 'fail', message: 'Course not found' });
      }

      const resources = await adapter.listSelectableResources(teacher, course, {
        query: q,
        limit: 30,
      });

      const agents = resources.map((a) => ({
        _id: a.id,
        name: a.name,
        source: a.source || 'other',
      }));

      logInfo('[LTI] /deeplink/course/:courseId/agents — loaded', {
        email,
        courseId,
        courseName: course.name,
        courseSource,
        agentCount: agents.length,
        agentSources: agents.reduce(
          (acc, a) => {
            acc[a.source] = (acc[a.source] || 0) + 1;
            return acc;
          },
          {} as Record<string, number>
        ),
      });

      return res.status(200).json({ status: 'success', agents });
    }
  );

  // ── Deep link: load categories for a course ─────────────────────────

  lti.app.get(
    '/deeplink/course/:courseId/categories',
    async (req: express.Request, res: express.Response) => {
      if (!adapter.listSelectableCategories) {
        return res.status(404).json({ status: 'fail', message: 'Category binding not supported' });
      }

      const email = getEmailFromLtiToken(res.locals?.token);
      const role = inferRoleFromLti(res);
      const name = getNameFromLtiToken(res.locals?.token) || email;
      const externalId = getExternalIdFromLti(res);
      const courseId = String(req.params.courseId ?? '').trim();

      const teacher = await adapter.resolveOrProvisionTeacher(email, name, role, externalId);
      if (!teacher) {
        return res.status(403).json({ status: 'fail', message: 'Not authorized' });
      }

      const { course } = await resolvePickerCourse(teacher, courseId, res, attachTeacherOnBrowse);

      if (!course) {
        return res.status(404).json({ status: 'fail', message: 'Course not found' });
      }

      const categories = await adapter.listSelectableCategories(teacher, course);

      logInfo('[LTI] /deeplink/course/:courseId/categories — loaded', {
        email,
        courseId,
        categoryCount: categories.length,
      });

      return res.status(200).json({
        status: 'success',
        categories: categories.map((c) => ({
          _id: c.id,
          name: c.name,
          description: c.description,
          agentCount: c.agentCount,
          isCourseStudentAgents: c.isCourseStudentAgents,
          source: c.source,
        })),
      });
    }
  );

  // ── Deep link: load gradable assignments for a course ───────────────

  lti.app.get(
    '/deeplink/course/:courseId/assignments',
    async (req: express.Request, res: express.Response) => {
      if (!adapter.listSelectableAssignments) {
        return res.status(404).json({ status: 'fail', message: 'Assignment binding not supported' });
      }
      const email = getEmailFromLtiToken(res.locals?.token);
      const role = inferRoleFromLti(res);
      const name = getNameFromLtiToken(res.locals?.token) || email;
      const teacher = await adapter.resolveOrProvisionTeacher(
        email,
        name,
        role,
        getExternalIdFromLti(res)
      );
      if (!teacher) {
        return res.status(403).json({ status: 'fail', message: 'Not authorized' });
      }
      const courseId = String(req.params.courseId ?? '').trim();
      const { course } = await resolvePickerCourse(teacher, courseId, res, attachTeacherOnBrowse);
      if (!course) {
        return res.status(404).json({ status: 'fail', message: 'Course not found' });
      }
      const assignments = await adapter.listSelectableAssignments(teacher, course, course.tenantId);
      // Adapter-specific fields pass through so host pickers can group and label items.
      return res.status(200).json({
        status: 'success',
        agsEnabled,
        assignments: assignments.map((a) => ({
          ...a,
          _id: a.id,
          source: a.source || 'other',
        })),
      });
    }
  );

  // ── Deep link submit — Build and return LTI deep link response ─────

  lti.app.post(
    '/deeplink/submit',
    express.urlencoded({ extended: true }),
    express.json({ limit: '64kb' }),
    async (req: express.Request, res: express.Response) => {
      const token = res.locals?.token;
      const email = getEmailFromLtiToken(token);
      const role = inferRoleFromLti(res);
      const name = getNameFromLtiToken(token) || email;
      const externalId = getExternalIdFromLti(res);

      const courseId = String(req.body?.courseId ?? '').trim();
      let resourceId = String(req.body?.agentId ?? '').trim();
      const categoryId = String(req.body?.categoryId ?? '').trim();
      const assignmentId = String(req.body?.assignmentId ?? '').trim();
      const newGrouping = req.body?.newGrouping as
        | { name?: string; description?: string; settings?: Record<string, unknown> }
        | undefined;
      const bindingTypeReq: LtiBindingType = assignmentId
        ? 'assignment'
        : categoryId
          ? 'category'
          : 'agent';

      const wantsJson =
        req.headers.accept?.includes('application/json') || req.query.format === 'json';

      const sendErr = (msg: string) => {
        if (wantsJson) return res.status(400).json({ error: msg });
        return res
          .status(200)
          .send(`<div style="font-family:system-ui;padding:24px;">${msg}</div>`);
      };

      try {
        logInfo('[LTI] /deeplink/submit — received', {
          email,
          role,
          courseId: courseId || '(none)',
          agentId: resourceId || '(none)',
          categoryId: categoryId || '(none)',
          assignmentId: assignmentId || '(none)',
          bindingType: bindingTypeReq,
          format: wantsJson ? 'json' : 'html',
        });

        const teacher = await adapter.resolveOrProvisionTeacher(email, name, role, externalId);
        if (!teacher) {
          logWarn('[LTI] /deeplink/submit — teacher not resolved', { email, role });
          return sendErr('Not authorized to configure this activity.');
        }

        if (!courseId) {
          return sendErr('Missing course.');
        }

        const { course } = await resolvePickerCourse(teacher, courseId, res, true);
        if (!course) {
          return sendErr('Course not found.');
        }

        const issuer = getIssuerFromLtiToken(token);
        const clientId = getClientIdFromLtiToken(token);
        const deploymentId = getDeploymentIdFromLtiToken(token);
        const contextId = getContextId(res);
        const resourceLinkId = getResourceLinkId(res);
        const bindingTenant = course.tenantId || adapter.resolveEffectiveTenant();

        await adapter.upsertCourseMap({
          issuer,
          clientId,
          deploymentId,
          contextId,
          courseId: course.id,
          createdBy: teacher.id,
          ...(bindingTenant ? { tenantId: bindingTenant } : {}),
        });

        const sendDeepLinkResponse = async (
          items: LtiDeepLinkItem[],
          saved: Record<string, string>
        ) => {
          const dlOptions = {
            message: 'Activity configured successfully.',
            log: `${prefix}_activity_configured`,
          };
          const settings =
            res.locals.token?.platformContext?.deepLinkingSettings ??
            token?.platformContext?.deepLinkingSettings;
          const returnUrl = settings?.deep_link_return_url;
          if (wantsJson) {
            if (returnUrl) {
              const jwt = await lti.DeepLinking.createDeepLinkingMessage(
                res.locals.token,
                items,
                dlOptions
              );
              return res.json({ jwt, returnUrl });
            }
            return res.json({ success: true, courseId: course!.id, ...saved });
          }
          if (returnUrl) {
            const form = await lti.DeepLinking.createDeepLinkingForm(
              res.locals.token,
              items,
              dlOptions
            );
            return res.status(200).send(form);
          }
          return res
            .status(200)
            .send(
              '<div style="font-family:system-ui;padding:24px;">Configuration saved. You can close this window.</div>'
            );
        };

        // ── Assignment (gradable) binding path ──
        if (bindingTypeReq === 'assignment') {
          if (!adapter.getSelectableAssignment) {
            return sendErr('Assignment binding not supported.');
          }
          const assignment = await adapter.getSelectableAssignment(
            teacher,
            course,
            assignmentId,
            bindingTenant
          );
          if (!assignment) {
            return sendErr('Assignment not found or not permitted.');
          }

          await adapter.upsertResourceBinding({
            issuer,
            clientId,
            deploymentId,
            contextId,
            resourceLinkId,
            courseId: course.id,
            resourceId: '',
            assignmentId: assignment.id,
            createdBy: teacher.id,
            bindingType: 'assignment',
            ...(bindingTenant ? { tenantId: bindingTenant } : {}),
          });

          const toolBase = getToolBaseUrl(req, opts.toolBaseUrl);
          const toAbsolute = (url: string) =>
            url.startsWith('http') ? url : `${toolBase}${url.startsWith('/') ? '' : '/'}${url}`;
          const item: LtiDeepLinkItem = {
            type: 'ltiResourceLink',
            title: assignment.title,
            url: trimTrailingSlashes(`${toolBase}${mountPath}${appRoute}`),
            custom: {
              [`${prefix}_course_id`]: course.id,
              [`${prefix}_assignment_id`]: assignment.id,
            },
          };
          if (assignment.description) item.text = assignment.description;
          if (assignment.iconUrl) {
            item.icon = { url: toAbsolute(assignment.iconUrl), width: 64, height: 64 };
            item.thumbnail = { url: toAbsolute(assignment.iconUrl), width: 200, height: 200 };
          }
          if (assignment.availableFrom || assignment.availableUntil) {
            item.available = {
              ...(assignment.availableFrom ? { startDateTime: assignment.availableFrom } : {}),
              ...(assignment.availableUntil ? { endDateTime: assignment.availableUntil } : {}),
            };
          }
          if (assignment.gradingEnabled && agsEnabled) {
            item.lineItem = buildAgsLineItemPayload({
              assignmentId: assignment.id,
              title: assignment.title,
              scoreMaximum: assignment.maxScore,
              tagPrefix: prefix,
              tag: assignment.lineItemTag,
            });
          }

          logInfo('[LTI] /deeplink/submit — assignment binding saved', {
            teacherId: teacher.id,
            courseId: course.id,
            assignmentId: assignment.id,
            lineItem: !!item.lineItem,
          });
          return sendDeepLinkResponse([item], {
            assignmentId: assignment.id,
            bindingType: 'assignment',
          });
        }

        // ── Category binding path ──
        if (bindingTypeReq === 'category') {
          if (!categoryId) {
            return sendErr('Please select a category.');
          }
          if (!adapter.getCategoryById) {
            return sendErr('Category binding not supported.');
          }
          const cat = await adapter.getCategoryById(categoryId, bindingTenant);
          if (!cat) {
            return sendErr('Category not found.');
          }

          await adapter.upsertResourceBinding({
            issuer,
            clientId,
            deploymentId,
            contextId,
            resourceLinkId,
            courseId: course.id,
            resourceId: '',
            createdBy: teacher.id,
            categoryId,
            bindingType: 'category',
            ...(bindingTenant ? { tenantId: bindingTenant } : {}),
          });

          const toolBase = getToolBaseUrl(req, opts.toolBaseUrl);
          const catLaunchUrl = trimTrailingSlashes(`${toolBase}${mountPath}${appRoute}`);

          const catItem: LtiDeepLinkItem = {
            type: 'ltiResourceLink',
            title: `${cat.name} (${cat.agentCount} agents)`,
            url: catLaunchUrl,
            custom: {
              [`${prefix}_course_id`]: course.id,
              [`${prefix}_category_id`]: categoryId,
            },
          };
          if (cat.description) catItem.text = cat.description;

          logInfo('[LTI] /deeplink/submit — category binding saved', {
            teacherId: teacher.id,
            courseId: course.id,
            categoryId,
            categoryName: cat.name,
          });

          const catDlOptions = {
            message: 'Activity configured successfully.',
            log: `${prefix}_activity_configured`,
          };

          const deepLinkSettingsCat =
            res.locals.token?.platformContext?.deepLinkingSettings ??
            token?.platformContext?.deepLinkingSettings;
          const hasDeepLinkReturnCat = !!deepLinkSettingsCat?.deep_link_return_url;

          if (wantsJson) {
            if (hasDeepLinkReturnCat) {
              const jwtToken = await lti.DeepLinking.createDeepLinkingMessage(
                res.locals.token,
                [catItem],
                catDlOptions
              );
              return res.json({
                jwt: jwtToken,
                returnUrl: deepLinkSettingsCat.deep_link_return_url,
              });
            }
            return res.json({
              success: true,
              courseId: course.id,
              categoryId,
              bindingType: 'category',
            });
          }

          if (hasDeepLinkReturnCat) {
            const form = await lti.DeepLinking.createDeepLinkingForm(
              res.locals.token,
              [catItem],
              catDlOptions
            );
            return res.status(200).send(form);
          }

          return res
            .status(200)
            .send(
              '<div style="font-family:system-ui;padding:24px;">Configuration saved. You can close this window.</div>'
            );
        }

        // ── Agent (single resource) binding path ──
        if (!resourceId && newGrouping?.name?.trim() && adapter.createSelectableResource) {
          const created = await adapter.createSelectableResource({
            user: teacher,
            course,
            name: String(newGrouping.name).trim(),
            description: newGrouping.description,
            settings: newGrouping.settings,
          });
          if (created) resourceId = created.id;
        }

        if (!resourceId) {
          return sendErr(
            `Please select ${adapter.resourceLabel === 'Agent' ? 'an' : 'a'} ${adapter.resourceLabel.toLowerCase()}.`
          );
        }

        const resource = await adapter.getSelectableResourceForDeepLinking(
          teacher,
          course,
          resourceId
        );
        if (!resource) {
          return sendErr(`${adapter.resourceLabel} not found or not permitted.`);
        }

        await adapter.ensureResourceInCourse(course, resource);

        await adapter.upsertResourceBinding({
          issuer,
          clientId,
          deploymentId,
          contextId,
          resourceLinkId,
          courseId: course.id,
          resourceId: resource.id,
          createdBy: teacher.id,
          bindingType: 'agent',
          ...(bindingTenant ? { tenantId: bindingTenant } : {}),
        });

        const toolBase = getToolBaseUrl(req, opts.toolBaseUrl);
        const launchUrl = trimTrailingSlashes(`${toolBase}${mountPath}${appRoute}`);

        let items: LtiDeepLinkItem[];
        if (adapter.buildDeepLinkItems) {
          items = adapter.buildDeepLinkItems(course, resource, launchUrl);
        } else {
          const toolBase2 = getToolBaseUrl(req, opts.toolBaseUrl);
          const toAbsolute = (url: string) =>
            url.startsWith('http') ? url : `${toolBase2}${url.startsWith('/') ? '' : '/'}${url}`;

          const item: LtiDeepLinkItem = {
            type: 'ltiResourceLink',
            title: resource.name,
            url: launchUrl,
            custom: {
              [`${prefix}_course_id`]: course.id,
              [`${prefix}_resource_id`]: resource.id,
            },
          };
          if (resource.description) {
            item.text = resource.description;
          }
          if (resource.iconUrl) {
            item.icon = { url: toAbsolute(resource.iconUrl), width: 64, height: 64 };
          }
          if (resource.thumbnailUrl) {
            item.thumbnail = { url: toAbsolute(resource.thumbnailUrl), width: 200, height: 200 };
          }
          items = [item];
        }

        logInfo('[LTI] /deeplink/submit — binding saved', {
          teacherId: teacher.id,
          courseId: course.id,
          courseName: course.name,
          resourceId: resource.id,
          resourceName: resource.name,
          launchUrl,
          itemCount: items.length,
        });

        const dlOptions = {
          message: 'Activity configured successfully.',
          log: `${prefix}_activity_configured`,
        };

        const deepLinkSettings =
          res.locals.token?.platformContext?.deepLinkingSettings ??
          token?.platformContext?.deepLinkingSettings;
        const hasDeepLinkReturn = !!deepLinkSettings?.deep_link_return_url;

        if (wantsJson) {
          if (hasDeepLinkReturn) {
            const jwt = await lti.DeepLinking.createDeepLinkingMessage(
              res.locals.token,
              items,
              dlOptions
            );
            const returnUrl = deepLinkSettings.deep_link_return_url;
            logInfo('[LTI] /deeplink/submit — returning JWT + returnUrl (JSON)', {
              teacherId: teacher.id,
              resourceId: resource.id,
              returnUrl,
              returnHost: safeUrlHost(returnUrl),
            });
            return res.json({ jwt, returnUrl });
          }

          logInfo(
            '[LTI] /deeplink/submit — no deep link settings (popup reconfig), returning success',
            {
              teacherId: teacher.id,
              courseId: course.id,
              resourceId: resource.id,
            }
          );
          return res.json({
            success: true,
            courseId: course.id,
            resourceId: resource.id,
          });
        }

        if (hasDeepLinkReturn) {
          const form = await lti.DeepLinking.createDeepLinkingForm(
            res.locals.token,
            items,
            dlOptions
          );
          logInfo('[LTI] /deeplink/submit — deep link response sent to Moodle', {
            teacherId: teacher.id,
            resourceId: resource.id,
          });
          return res.status(200).send(form);
        }

        return res
          .status(200)
          .send(
            '<div style="font-family:system-ui;padding:24px;">Configuration saved. You can close this window.</div>'
          );
      } catch (e: any) {
        logError('[LTI] /deeplink/submit failed', { message: e?.message, stack: e?.stack });
        return sendErr('Failed to save configuration. Please try again.');
      }
    }
  );

  // ── Student: category agent picker ──────────────────────────────────

  lti.app.get(
    '/category/:categoryId/agents',
    async (req: express.Request, res: express.Response) => {
      try {
        if (!adapter.getCategoryById || !adapter.listCategoryAgents) {
          return res
            .status(404)
            .json({ status: 'fail', message: 'Category binding not supported' });
        }

        const categoryId = String(req.params.categoryId ?? '').trim();
        if (!categoryId) {
          return res.status(400).json({ status: 'fail', message: 'Missing categoryId' });
        }

        const token = res.locals?.token;
        const binding = await adapter.findResourceBinding({
          ...buildPlatformContext(token, res),
          resourceLinkId: getResourceLinkId(res),
        });
        if (!binding || binding.bindingType !== 'category' || binding.categoryId !== categoryId) {
          return res
            .status(403)
            .json({ status: 'fail', message: 'Category is not bound to this launch' });
        }
        const tenantId = binding.tenantId || (await adapter.resolveTenantFromBinding(binding));

        const cat = await adapter.getCategoryById(categoryId, tenantId);
        if (!cat) {
          return res.status(404).json({ status: 'fail', message: 'Category not found' });
        }

        const agents = await adapter.listCategoryAgents(categoryId, tenantId);

        return res.status(200).json({
          status: 'success',
          category: {
            _id: cat.id,
            name: cat.name,
            description: cat.description,
            iconUrl: cat.iconUrl,
            backgroundUrl: cat.backgroundUrl,
            agentCount: cat.agentCount,
            isCourseStudentAgents: cat.isCourseStudentAgents,
            courseId: cat.courseId,
          },
          agents: agents.map((a) => ({
            _id: a.id,
            name: a.name,
            description: a.description,
            iconUrl: a.iconUrl,
            owner: (a as any).owner || undefined,
          })),
        });
      } catch (e: any) {
        logError('[LTI] /category/:categoryId/agents failed', {
          message: e?.message,
          stack: e?.stack,
        });
        return res.status(500).json({ status: 'fail', message: 'Failed to load category agents' });
      }
    }
  );

  // ── Teacher management page — shown on normal launch for teachers ──

  lti.app.get('/launch/manage', async (req: express.Request, res: express.Response) => {
    try {
      setNoStoreHeaders(res);
      const token = res.locals?.token;
      const email = getEmailFromLtiToken(token);
      const role = inferRoleFromLti(res);
      const name = getNameFromLtiToken(token) || email;
      const externalId = getExternalIdFromLti(res);
      const ltik = String(req.query?.ltik ?? '').trim();

      logInfo('[LTI] /launch/manage — loading management page', {
        email,
        role,
        hasLtik: !!ltik,
      });

      const teacher = await adapter.resolveOrProvisionTeacher(email, name, role, externalId);
      if (!teacher) {
        logWarn('[LTI] /launch/manage — teacher not resolved', { email, role });
        return res
          .status(200)
          .send(
            '<div style="font-family:system-ui;padding:24px;">Not authorized. LMS role must be Instructor.</div>'
          );
      }

      const issuer = getIssuerFromLtiToken(token);
      const clientId = getClientIdFromLtiToken(token);
      const deploymentId = getDeploymentIdFromLtiToken(token);
      const contextId = getContextId(res);
      const resourceLinkId = getResourceLinkId(res);
      const frontend = getFrontendBaseUrl(req, opts.frontendBaseUrl);
      const bindingKey = { issuer, clientId, deploymentId, contextId, resourceLinkId };

      if (teacherDeepLinkedLaunch === 'content') {
        const deepLink = readDeepLinkSelection(getCustom(res), prefix);
        if (deepLink.configured) {
          try {
            const existing = await adapter.findResourceBinding(bindingKey);
            await adoptDeepLinkBinding(token, res, deepLink, existing);
          } catch (adoptError: any) {
            logWarn('[LTI] /launch/manage — failed to adopt deep link binding (continuing)', {
              message: adoptError?.message,
            });
          }
          const target = buildContentLaunchUrl(frontend, deepLink, false);
          if (target) {
            logInfo('[LTI] /launch/manage — deep link already configured, opening content', {
              email,
              bindingType: deepLink.bindingType,
              courseId: deepLink.courseId,
            });
            return lti.redirect(res, target, { newResource: true });
          }
        }
      }

      const binding = await adapter.findResourceBinding(bindingKey);
      const bindingTenant = binding
        ? binding.tenantId || (await adapter.resolveTenantFromBinding(binding))
        : undefined;
      const withPreview = (url: string) =>
        learnerPreview ? `${url}&preview=student` : url;

      let courseName: string | undefined;
      let agentName: string | undefined;
      let categoryName: string | undefined;
      let agentCount: number | undefined;
      let previewUrl: string | undefined;
      const bindingType = binding?.bindingType || 'agent';

      if (binding?.courseId) {
        const course = await adapter.getCourseById(binding.courseId, bindingTenant);
        courseName = course?.name;
      }

      if (bindingType === 'category' && binding?.categoryId && adapter.getCategoryById) {
        const cat = await adapter.getCategoryById(binding.categoryId, bindingTenant);
        categoryName = cat?.name;
        agentCount = cat?.agentCount;
        const qs = new URLSearchParams();
        qs.set('categoryId', binding.categoryId);
        qs.set('lti', '1');
        qs.set('embedded', '1');
        if (binding.courseId) qs.set('courseId', binding.courseId);
        if (learnerPreview) qs.set('preview', 'student');
        qs.set('ltik', ltik);
        previewUrl = `${frontend}/lti/launch?${qs.toString()}`;
      } else if (bindingType === 'assignment' && binding?.assignmentId) {
        if (adapter.getAssignmentById) {
          const assignment = await adapter.getAssignmentById(binding.assignmentId, bindingTenant);
          agentName = assignment?.title;
        }
        const launchUrl = buildContentLaunchUrl(frontend, binding, false);
        previewUrl = launchUrl
          ? `${withPreview(launchUrl)}&ltik=${encodeURIComponent(ltik)}`
          : undefined;
      } else if (binding?.resourceId) {
        if (adapter.getResourceById) {
          const resource = await adapter.getResourceById(binding.resourceId, bindingTenant);
          agentName = resource?.name;
        }
        previewUrl =
          launchDestination === 'app'
            ? `${withPreview(`${frontend}/lti/launch?agentId=${encodeURIComponent(binding.resourceId)}&lti=1&embedded=1`)}&ltik=${encodeURIComponent(ltik)}`
            : `${frontend}/embed/${encodeURIComponent(binding.resourceId)}`;
      }

      const configured =
        bindingType === 'category'
          ? !!(binding?.categoryId && binding?.courseId)
          : bindingType === 'assignment'
            ? !!(binding?.assignmentId && binding?.courseId)
            : !!(binding?.resourceId && binding?.courseId);
      const deepLinkUrl = `${frontend}/lti/deeplink?ltik=${encodeURIComponent(ltik)}`;
      const updateUrl = `${mountPath}/launch/manage/update?ltik=${encodeURIComponent(ltik)}`;
      const showSuccess = String(req.query?.updated ?? '').trim() === '1';

      logInfo('[LTI] /launch/manage — rendering', {
        teacherId: teacher.id,
        email,
        configured,
        bindingType,
      });

      return res.status(200).send(
        renderTeacherManagePage({
          title: adapter.deepLinkPageTitle,
          resourceLabel: adapter.resourceLabel,
          assignmentLabel: adapter.assignmentLabel,
          email,
          courseName,
          agentName: categoryName || agentName,
          configured,
          deepLinkUrl,
          previewUrl,
          updateUrl,
          success: showSuccess,
          bindingType,
          agentCount,
        })
      );
    } catch (e: any) {
      logError('[LTI] /launch/manage failed', { message: e?.message, stack: e?.stack });
      return res
        .status(200)
        .send(
          '<div style="font-family:system-ui;padding:24px;">Failed to load management page. Please re-launch from Moodle.</div>'
        );
    }
  });

  // ── Teacher management: update binding ────────────────────────────

  lti.app.post(
    '/launch/manage/update',
    express.urlencoded({ extended: true }),
    async (req: express.Request, res: express.Response) => {
      try {
        const token = res.locals?.token;
        const email = getEmailFromLtiToken(token);
        const role = inferRoleFromLti(res);
        const name = getNameFromLtiToken(token) || email;
        const externalId = getExternalIdFromLti(res);
        const ltik = String(req.query?.ltik ?? '').trim();

        const courseId = String(req.body?.courseId ?? '').trim();
        const resourceId = String(req.body?.agentId ?? '').trim();

        logInfo('[LTI] /launch/manage/update — received', {
          email,
          role,
          courseId: courseId || '(none)',
          agentId: resourceId || '(none)',
        });

        const teacher = await adapter.resolveOrProvisionTeacher(email, name, role, externalId);
        if (!teacher) {
          return res
            .status(200)
            .send(
              '<div style="font-family:system-ui;padding:24px;">Not authorized to configure this activity.</div>'
            );
        }

        if (!courseId || !resourceId) {
          return res
            .status(200)
            .send(
              '<div style="font-family:system-ui;padding:24px;">Missing course or agent selection.</div>'
            );
        }

        const { course } = await resolvePickerCourse(teacher, courseId, res, true);
        if (!course) {
          return res
            .status(200)
            .send('<div style="font-family:system-ui;padding:24px;">Course not found.</div>');
        }

        const resource = await adapter.getSelectableResourceForDeepLinking(
          teacher,
          course,
          resourceId
        );
        if (!resource) {
          return res
            .status(200)
            .send(
              `<div style="font-family:system-ui;padding:24px;">${adapter.resourceLabel} not found or not permitted.</div>`
            );
        }

        await adapter.ensureResourceInCourse(course, resource);

        const issuer = getIssuerFromLtiToken(token);
        const clientId = getClientIdFromLtiToken(token);
        const deploymentId = getDeploymentIdFromLtiToken(token);
        const contextId = getContextId(res);
        const resourceLinkId = getResourceLinkId(res);
        const bindingTenant = course.tenantId || adapter.resolveEffectiveTenant();

        await adapter.upsertCourseMap({
          issuer,
          clientId,
          deploymentId,
          contextId,
          courseId: course.id,
          createdBy: teacher.id,
          ...(bindingTenant ? { tenantId: bindingTenant } : {}),
        });

        await adapter.upsertResourceBinding({
          issuer,
          clientId,
          deploymentId,
          contextId,
          resourceLinkId,
          courseId: course.id,
          resourceId: resource.id,
          createdBy: teacher.id,
          ...(bindingTenant ? { tenantId: bindingTenant } : {}),
        });

        logInfo('[LTI] Teacher reconfigured activity binding', {
          teacherId: teacher.id,
          courseId: course.id,
          resourceId: resource.id,
          contextId,
          resourceLinkId,
        });

        const redirectUrl = `${mountPath}/launch/manage?ltik=${encodeURIComponent(ltik)}&updated=1`;
        return lti.redirect(res, redirectUrl, { newResource: true });
      } catch (e: any) {
        logError('[LTI] /launch/manage/update failed', {
          message: e?.message,
          stack: e?.stack,
        });
        return res
          .status(200)
          .send(
            '<div style="font-family:system-ui;padding:24px;">Failed to update configuration. Please try again.</div>'
          );
      }
    }
  );

  } // end if (!skipDeepLinking) — deep-linking surfaces

  // ── Deploy ltijs & register platform from env ──────────────────────

  await lti.deploy({ serverless: true });

  const platformUrl = String(process.env.LTI_PLATFORM_URL ?? '').trim();
  const platformClientId = String(process.env.LTI_PLATFORM_CLIENT_ID ?? '').trim();
  const platformAuthEndpoint = String(process.env.LTI_PLATFORM_AUTH_ENDPOINT ?? '').trim();
  const platformTokenEndpoint = String(process.env.LTI_PLATFORM_TOKEN_ENDPOINT ?? '').trim();
  const platformKeysetUrl = String(process.env.LTI_PLATFORM_KEYSET_URL ?? '').trim();
  const platformName = String(process.env.LTI_PLATFORM_NAME ?? 'Moodle').trim();

  if (
    platformUrl &&
    platformClientId &&
    platformAuthEndpoint &&
    platformTokenEndpoint &&
    platformKeysetUrl
  ) {
    try {
      await lti.registerPlatform(
        {
          url: platformUrl,
          name: platformName,
          clientId: platformClientId,
          authenticationEndpoint: platformAuthEndpoint,
          accesstokenEndpoint: platformTokenEndpoint,
          authConfig: { method: 'JWK_SET', key: platformKeysetUrl },
        },
        lti.getPlatform?.bind(lti),
        undefined,
        lti.Database
      );
      logInfo('[LTI] Platform registered/updated from env', {
        url: platformUrl,
        clientId: platformClientId,
      });
    } catch (e: any) {
      logWarn('[LTI] Failed to register platform from env', {
        url: platformUrl,
        clientId: platformClientId,
        message: e?.message,
      });
    }
  } else if (
    platformUrl ||
    platformClientId ||
    platformAuthEndpoint ||
    platformTokenEndpoint ||
    platformKeysetUrl
  ) {
    logWarn('[LTI] Platform env vars partially set; skipping platform registration');
  }

  // Catch-all error handler inside lti.app — prevents ltijs middleware errors
  // from becoming unhandled rejections that crash the server.
  lti.app.use(
    (err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
      logError('[LTI] Error caught by LTI error handler', {
        message: err?.message,
        stack: err?.stack,
        path: _req?.path,
        method: _req?.method,
      });
      if (!res.headersSent) {
        return res
          .status(500)
          .send(
            '<div style="font-family:system-ui;padding:24px;">LTI internal error. Please re-launch from Moodle.</div>'
          );
      }
      next(err);
    }
  );

  // ── LTI 1.0a / 1.1 (legacy) router ─────────────────────────────────────
  // Mounted on the host app (not lti.app) BEFORE the main mount so its more
  // specific prefix wins over the ltijs catch-all. Requires a consumerStore and
  // a signing secret; otherwise it stays disabled with a warning.
  let legacyMounted = false;
  if (legacyEnabled) {
    if (!opts.consumerStore) {
      logWarn('[LTI] legacyLti enabled but no consumerStore supplied; 1.0a/1.1 path disabled');
    } else if (!launchTicketSecret) {
      logWarn(
        '[LTI] legacyLti enabled but no launchTicketSecret/bindTokenSecret; 1.0a/1.1 path disabled'
      );
    } else {
      const nonceStore = opts.nonceStore ?? createInMemoryNonceStore(legacyNonceTtlMs);
      const lti11Router = createLti11Router({
        adapter,
        consumerStore: opts.consumerStore,
        nonceStore,
        gradeLinkStore,
        connectMode,
        onNormalizedLaunch,
        resolveLoginSession: opts.resolveLoginSession,
        institutionalIdClaim,
        mountPath,
        legacyMountPath,
        launchRedirectPath,
        autoMapCourse,
        autoEnrollStudents,
        bindTokenSecret: opts.bindTokenSecret,
        launchTicketSecret,
        timestampWindowSeconds: legacyTimestampWindowSeconds,
        legacyDeepLinking,
        toolBaseUrl: opts.toolBaseUrl,
        frontendBaseUrl: opts.frontendBaseUrl,
        customFieldPrefix: prefix,
        deepLinkPageTitle: fullAdapter.deepLinkPageTitle ?? 'Configure Activity',
        resourceLabel: fullAdapter.resourceLabel ?? 'Resource',
      });
      app.use(`${mountPath}${legacyMountPath}`, lti11Router);
      legacyMounted = true;
      logInfo('[LTI] Legacy 1.0a/1.1 path enabled', {
        mount: `${mountPath}${legacyMountPath}`,
        legacyDeepLinking,
      });
    }
  }

  // ── Dynamic Registration (one-link setup) ──────────────────────────────
  // Mounted on the host app before the main mount so it replaces ltijs's own
  // `/register` route, which answers 403 when its service is not configured.
  let registrationUrl = 'disabled';
  if (opts.dynamicRegistration !== false) {
    const dynReg = opts.dynamicRegistration ?? {};
    const requestedOrigins =
      dynReg.allowedOrigins ?? String(process.env.LTI_DYNREG_ALLOWED_ORIGINS ?? '').split(',');
    const allowedOrigins = normalizeAllowedOrigins(requestedOrigins);
    if (allowedOrigins.length) {
      const route = `/${(dynReg.route ?? '').trim().replace(/^\//, '')}`;
      const path = `${mountPath}${route === '/' ? DEFAULT_DYNAMIC_REGISTRATION_ROUTE : route}`;
      app.get(
        path,
        createDynamicRegistrationHandler(
          {
            ...dynReg,
            toolName:
              dynReg.toolName?.trim() ||
              String(process.env.LTI_DYNREG_TOOL_NAME ?? '').trim() ||
              'LTI Tool',
            autoActivate: dynReg.autoActivate ?? truthy(process.env.LTI_DYNREG_AUTO_ACTIVATE),
            getProvider: () => lti,
            getMountUrl: (req) => `${getToolBaseUrl(req, opts.toolBaseUrl)}${mountPath}`,
            appRoute,
            loginRoute,
            keysetRoute,
            deepLinking: shouldRegisterDeepLinkHandler(connectMode, !!onNormalizedLaunch),
            agsEnabled,
          },
          allowedOrigins
        )
      );
      registrationUrl = path;
    } else if (opts.dynamicRegistration) {
      logWarn('[LTI] dynamicRegistration needs allowedOrigins; one-link setup is disabled');
    }
  }

  app.use(mountPath, lti.app);

  logInfo('[LTI] Enabled', {
    mountPath,
    loginUrl: `${mountPath}${loginRoute}`,
    keysetUrl: `${mountPath}${keysetRoute}`,
    launchUrl: `${mountPath}${appRoute}`,
    registrationUrl,
    devMode,
    ltiaas,
    tokenMaxAge,
    cookiesSecure,
    cookiesSameSite,
    skipDeepLinking,
    loginOnlyLaunchPath: skipDeepLinking ? launchRedirectPath : '(deep-linking enabled)',
    autoMapCourse: skipDeepLinking ? '(n/a)' : autoMapCourse,
    autoEnrollStudents: skipDeepLinking ? '(n/a)' : autoEnrollStudents,
    legacyLti: legacyMounted ? `${mountPath}${legacyMountPath}` : 'disabled',
    agsEnabled,
    dbBackend: opts.dbPlugin ? 'plugin' : 'mongo-url',
  });
}
