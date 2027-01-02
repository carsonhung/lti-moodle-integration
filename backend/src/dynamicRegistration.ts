/**
 * LTI Dynamic Registration — one-link tool setup.
 *
 * An LMS admin pastes `${toolBaseUrl}${mountPath}/register` into the LMS. The
 * LMS opens it with `openid_configuration` and `registration_token`; this
 * handler reads the LMS configuration, registers the tool there, and stores the
 * LMS as a platform in ltijs.
 *
 * The route is public and a registered platform can vouch for any user's email,
 * so every URL involved must be on an explicitly allowed origin of one LMS, and a
 * platform that is already stored is never changed from here. ltijs ships its own
 * registration service, but it fetches whatever URL the request names.
 */

import type express from 'express';
import type { LtiDynamicRegistrationOptions } from './types';
import { escapeHtml, safeStr, trimTrailingSlashes } from './helpers';
import { logError, logInfo, logWarn } from './logger';
import { AGS_LINEITEM_READONLY_SCOPE, AGS_LINEITEM_SCOPE, AGS_SCORE_SCOPE } from './grades/ags';

const TOOL_CONFIGURATION_CLAIM = 'https://purl.imsglobal.org/spec/lti-tool-configuration';
const PLATFORM_CONFIGURATION_CLAIM = 'https://purl.imsglobal.org/spec/lti-platform-configuration';
const REQUEST_TIMEOUT_MS = 10_000;

export const DEFAULT_DYNAMIC_REGISTRATION_ROUTE = '/register';

/** The origins of one LMS. */
type OriginGroup = readonly string[];

/** An error whose message is safe and useful to show to the LMS admin. */
class RegistrationError extends Error {
  constructor(
    message: string,
    readonly status = 400
  ) {
    super(message);
  }
}

export interface DynamicRegistrationConfig extends LtiDynamicRegistrationOptions {
  getProvider: () => any;
  /** Absolute URL of the LTI mount, e.g. `https://app.example.com/api/lti`. */
  getMountUrl: (req: express.Request) => string;
  appRoute: string;
  loginRoute: string;
  keysetRoute: string;
  deepLinking: boolean;
  agsEnabled: boolean;
}

/**
 * Reduce configured entries to origins, one group per LMS, dropping (and
 * reporting) invalid ones. An entry is one origin, or several that belong to the
 * same LMS: an array, or a string joined with `+`.
 */
export function normalizeAllowedOrigins(
  entries: ReadonlyArray<string | readonly string[]> | undefined
): string[][] {
  const groups = new Map<string, string[]>();
  for (const entry of entries ?? []) {
    const origins = new Set<string>();
    for (const item of (Array.isArray(entry) ? entry : [entry]).flatMap((v) => safeStr(v).split('+'))) {
      const value = item.trim();
      if (!value) continue;
      try {
        const url = new URL(value);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('not http(s)');
        origins.add(url.origin);
      } catch {
        logWarn('[LTI] Dynamic registration: ignoring invalid allowed origin', { value });
      }
    }
    if (origins.size) groups.set([...origins].sort().join(' '), [...origins]);
  }
  return [...groups.values()];
}

/** Check one address and return it with the groups that can still be this LMS. */
function requireAllowedUrl(
  value: unknown,
  label: string,
  allowed: readonly OriginGroup[]
): { url: string; allowed: OriginGroup[] } {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) throw new RegistrationError(`The LMS did not provide its ${label}.`);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new RegistrationError(`The LMS provided an invalid ${label}.`);
  }
  const matching = allowed.filter((group) => group.includes(url.origin));
  if (!matching.length || url.username || url.password) {
    logWarn('[LTI] Dynamic registration: origin not allowed, or not grouped with this LMS', {
      label,
      origin: url.origin,
      expected: allowed,
    });
    throw new RegistrationError(`The ${label} is not on an address this tool accepts for this LMS.`, 403);
  }
  return { url: raw, allowed: matching };
}

/**
 * Rebuild a request-supplied URL so its host comes from the configured list and
 * the rest is re-encoded, never reusing the caller's string for the request.
 */
function pinToAllowedOrigin(value: string, allowed: readonly OriginGroup[]): string {
  const url = new URL(value);
  const origin = allowed.flat().find((candidate) => candidate === url.origin);
  if (!origin) throw new RegistrationError('The LMS address is not accepted by this tool.', 403);
  let path: string;
  try {
    path = url.pathname
      .split('/')
      .map((segment) => encodeURIComponent(decodeURIComponent(segment)))
      .join('/');
  } catch {
    throw new RegistrationError('The LMS provided an invalid configuration address.');
  }
  const query = [...url.searchParams]
    .map(([key, item]) => `${encodeURIComponent(key)}=${encodeURIComponent(item)}`)
    .join('&');
  return `${origin}${path}${query ? `?${query}` : ''}`;
}

async function requestJson(url: string, label: string, init: RequestInit = {}): Promise<any> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      // A redirect could leave the allowed origins.
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (e: any) {
    logWarn(`[LTI] Dynamic registration: ${label} request failed`, {
      message: e?.cause?.message || e?.message,
    });
    throw new RegistrationError(`Could not reach the LMS (${label}).`, 502);
  }
  const text = await response.text();
  if (!response.ok) {
    logWarn(`[LTI] Dynamic registration: ${label} rejected`, {
      status: response.status,
      body: text.slice(0, 500),
    });
    throw new RegistrationError(
      `The LMS refused the request (${label}, HTTP ${response.status}). ` +
        'The registration link may have expired; start again from the LMS.',
      502
    );
  }
  try {
    const body = JSON.parse(text);
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch {
    // reported below
  }
  throw new RegistrationError(`The LMS returned an unreadable response (${label}).`, 502);
}

function buildToolRegistration(config: DynamicRegistrationConfig, mountUrl: string) {
  const launchUrl = trimTrailingSlashes(`${mountUrl}${config.appRoute}`);
  const messages: Array<Record<string, unknown>> = [{ type: 'LtiResourceLinkRequest' }];
  if (config.deepLinking) {
    messages.push({ type: 'LtiDeepLinkingRequest', target_link_uri: launchUrl });
  }
  const scopes = config.agsEnabled
    ? [AGS_LINEITEM_SCOPE, AGS_LINEITEM_READONLY_SCOPE, AGS_SCORE_SCOPE]
    : [];
  return {
    application_type: 'web',
    response_types: ['id_token'],
    grant_types: ['implicit', 'client_credentials'],
    initiate_login_uri: `${mountUrl}${config.loginRoute}`,
    redirect_uris: [launchUrl],
    jwks_uri: `${mountUrl}${config.keysetRoute}`,
    token_endpoint_auth_method: 'private_key_jwt',
    client_name: config.toolName,
    ...(config.logoUrl ? { logo_uri: config.logoUrl } : {}),
    scope: scopes.join(' '),
    [TOOL_CONFIGURATION_CLAIM]: {
      domain: new URL(mountUrl).host,
      ...(config.description ? { description: config.description } : {}),
      target_link_uri: launchUrl,
      ...(config.customParameters ? { custom_parameters: config.customParameters } : {}),
      // The session bridge needs the email; Moodle derives its privacy settings from this.
      claims: ['iss', 'sub', 'name', 'given_name', 'family_name', 'email'],
      messages,
    },
  };
}

interface PlatformAddresses {
  authenticationEndpoint: string;
  accesstokenEndpoint: string;
  keysetUrl: string;
  authorizationServer: string;
}

/** Names of the addresses that differ from the ones stored for `stored`. */
async function changedAddresses(stored: any, found: PlatformAddresses): Promise<string[]> {
  const authConfig = await stored.platformAuthConfig();
  const pairs: Array<[string, unknown, string]> = [
    ['authenticationEndpoint', await stored.platformAuthenticationEndpoint(), found.authenticationEndpoint],
    ['accesstokenEndpoint', await stored.platformAccessTokenEndpoint(), found.accesstokenEndpoint],
    ['keysetUrl', authConfig?.method === 'JWK_SET' ? authConfig.key : undefined, found.keysetUrl],
  ];
  // Optional: an LMS that leaves it out does not ask for a change.
  if (found.authorizationServer) {
    pairs.push([
      'authorizationServer',
      await stored.platformAuthorizationServer(),
      found.authorizationServer,
    ]);
  }
  return pairs.filter(([, before, now]) => before !== now).map(([name]) => name);
}

function originOf(value: unknown): string | undefined {
  try {
    return new URL(safeStr(value)).origin;
  } catch {
    return undefined;
  }
}

/** The origins a stored platform uses, its issuer's first. */
async function storedOrigins(stored: any): Promise<Array<string | undefined>> {
  return [
    await stored.platformUrl(),
    await stored.platformAuthenticationEndpoint(),
    await stored.platformAccessTokenEndpoint(),
    (await stored.platformAuthConfig())?.key,
  ].map(originOf);
}

/**
 * Whether `autoActivate` may cover this registration. An LMS is known by its
 * origins, not its exact issuer: anyone who can put files on its site can also
 * claim an issuer such as `https://lms.example.com/files`.
 */
async function mayAutoActivate(
  lti: any,
  issuer: string,
  found: PlatformAddresses,
  lmsOrigins: readonly string[]
): Promise<boolean> {
  let known = false;
  for (const stored of await lti.getAllPlatforms()) {
    if (!(await storedOrigins(stored)).some((origin) => origin && lmsOrigins.includes(origin))) continue;
    known = true;
    if (
      (await stored.platformUrl()) === issuer &&
      (await stored.platformActive()) &&
      !(await changedAddresses(stored, found)).length
    ) {
      return true;
    }
  }
  return !known;
}

/**
 * Whether a token audience belongs to another stored LMS, such as one an admin
 * added by hand. Accepting it would let this LMS reuse the tool's signed token
 * requests there.
 */
async function isAudienceOfAnotherLms(
  lti: any,
  audience: string,
  lmsOrigins: readonly string[]
): Promise<boolean> {
  const audienceOrigin = originOf(audience);
  if (audienceOrigin && lmsOrigins.includes(audienceOrigin)) return false;
  for (const stored of await lti.getAllPlatforms()) {
    const origins = await storedOrigins(stored);
    if (origins[0] && lmsOrigins.includes(origins[0])) continue;
    if (audience === (await stored.platformAuthorizationServer())) return true;
    // Opaque origins (urn: and the like) are all "null".
    if (audienceOrigin && audienceOrigin !== 'null' && origins.includes(audienceOrigin)) return true;
  }
  return false;
}

async function registerWithPlatform(
  config: DynamicRegistrationConfig,
  allowed: readonly OriginGroup[],
  req: express.Request
): Promise<{ active: boolean }> {
  // Every address narrows this down, so that one allowed LMS cannot register as another.
  let candidates = allowed;
  const address = (value: unknown, label: string): string => {
    const checked = requireAllowedUrl(value, label, candidates);
    candidates = checked.allowed;
    return checked.url;
  };
  const configurationUrl = pinToAllowedOrigin(
    address(req.query.openid_configuration, 'configuration address'),
    allowed
  );
  const registrationToken =
    typeof req.query.registration_token === 'string' ? req.query.registration_token.trim() : '';

  const platform = await requestJson(configurationUrl, 'configuration', {
    headers: { Accept: 'application/json' },
  });
  const issuer = address(platform.issuer, 'issuer');
  const authenticationEndpoint = address(platform.authorization_endpoint, 'authentication endpoint');
  const accesstokenEndpoint = address(platform.token_endpoint, 'token endpoint');
  const keysetUrl = address(platform.jwks_uri, 'keyset address');
  const registrationEndpoint = address(platform.registration_endpoint, 'registration endpoint');
  // The token audience may be any identifier, but not another allowed LMS: that would
  // let this one reuse the tool's signed token requests there.
  const authorizationServer = safeStr(platform.authorization_server).trim();
  if (
    URL.canParse(authorizationServer) &&
    allowed.flat().includes(new URL(authorizationServer).origin)
  ) {
    address(authorizationServer, 'authorization server');
  }
  const lmsOrigins = candidates.flat();
  const lti = config.getProvider();
  if (authorizationServer && (await isAudienceOfAnotherLms(lti, authorizationServer, lmsOrigins))) {
    logWarn('[LTI] Dynamic registration: token audience belongs to another platform', {
      issuer,
      authorizationServer,
    });
    throw new RegistrationError('The authorization server belongs to another LMS this tool knows.', 403);
  }

  const registered = await requestJson(registrationEndpoint, 'registration', {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...(registrationToken ? { Authorization: `Bearer ${registrationToken}` } : {}),
    },
    body: JSON.stringify(buildToolRegistration(config, config.getMountUrl(req))),
  });
  const clientId = typeof registered.client_id === 'string' ? registered.client_id.trim() : '';
  if (!clientId) throw new RegistrationError('The LMS did not return a client ID.', 502);

  const existing = await lti.getPlatform(issuer, clientId);
  const addresses = { authenticationEndpoint, accesstokenEndpoint, keysetUrl, authorizationServer };
  if (existing) {
    // Anyone who can put files on an allowed origin can get here, so a stored
    // platform keeps its keys and endpoints. Only an app admin changes them.
    const changed = await changedAddresses(existing, addresses);
    if (changed.length) {
      logWarn('[LTI] Dynamic registration: known platform sent other addresses', {
        issuer,
        clientId,
        changed,
      });
      throw new RegistrationError(
        'This LMS is already registered with other details. An administrator of this ' +
          'application must change them.',
        409
      );
    }
    const active: boolean = await existing.platformActive();
    logInfo('[LTI] Platform was already registered', { issuer, clientId, active });
    return { active };
  }

  const active =
    config.autoActivate === true && (await mayAutoActivate(lti, issuer, addresses, lmsOrigins));
  const product = safeStr(platform[PLATFORM_CONFIGURATION_CLAIM]?.product_family_code).trim();
  const saved = await lti.registerPlatform(
    {
      url: issuer,
      name: `${product || 'LMS'} (${new URL(issuer).host})`,
      clientId,
      authenticationEndpoint,
      accesstokenEndpoint,
      ...(authorizationServer ? { authorizationServer } : {}),
      authConfig: { method: 'JWK_SET', key: keysetUrl },
    },
    lti.getPlatform?.bind(lti),
    undefined,
    lti.Database
  );

  try {
    await saved.platformActive(active);
  } catch (e) {
    // ltijs treats a platform without a status as active, so don't leave one behind.
    await lti.deletePlatform(issuer, clientId);
    throw e;
  }
  logInfo('[LTI] Platform registered dynamically', { issuer, clientId, active });
  return { active };
}

function renderPage(title: string, message: string, autoClose: boolean): string {
  const close =
    "(window.opener||window.parent).postMessage({subject:'org.imsglobal.lti.close'},'*')";
  return (
    '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">' +
    `<title>${escapeHtml(title)}</title></head>` +
    '<body style="font-family:system-ui;padding:24px;">' +
    `<h1 style="font-size:18px;">${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>` +
    `<button type="button" onclick="${close}">Close</button>` +
    `${autoClose ? `<script>${close}</script>` : ''}</body></html>`
  );
}

/** Express handler for the registration URL. `allowed` has one group per LMS and must not be empty. */
export function createDynamicRegistrationHandler(
  config: DynamicRegistrationConfig,
  allowed: readonly OriginGroup[]
): express.RequestHandler {
  return async (req, res) => {
    // The URL carries the registration token.
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
      const { active } = await registerWithPlatform(config, allowed, req);
      return res
        .status(200)
        .send(
          active
            ? renderPage('Registration complete', 'Activate the tool in your LMS to start using it.', true)
            : renderPage(
                'Registration received',
                'Activate the tool in your LMS. Launches will work once an administrator of ' +
                  'this application has also activated your LMS here.',
                false
              )
        );
    } catch (e: any) {
      if (e instanceof RegistrationError) {
        logWarn('[LTI] Dynamic registration refused', { message: e.message });
        return res.status(e.status).send(renderPage('Registration failed', e.message, false));
      }
      logError('[LTI] Dynamic registration failed', { message: e?.message, stack: e?.stack });
      return res
        .status(500)
        .send(renderPage('Registration failed', 'Something went wrong. Please try again.', false));
    }
  };
}
