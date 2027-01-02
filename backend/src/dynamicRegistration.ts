/**
 * LTI Dynamic Registration — one-link tool setup.
 *
 * An LMS admin pastes `${toolBaseUrl}${mountPath}/register` into the LMS. The
 * LMS opens it with `openid_configuration` and `registration_token`; this
 * handler reads the LMS configuration, registers the tool there, and stores the
 * LMS as a platform in ltijs.
 *
 * The route is public and a registered platform can vouch for any user's email,
 * so every URL involved must be on an explicitly allowed origin. ltijs ships its
 * own registration service, but it fetches whatever URL the request names.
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

/** Reduce configured entries to origins, dropping (and reporting) invalid ones. */
export function normalizeAllowedOrigins(entries: readonly string[] | undefined): string[] {
  const origins = new Set<string>();
  for (const entry of entries ?? []) {
    const value = safeStr(entry).trim();
    if (!value) continue;
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('not http(s)');
      origins.add(url.origin);
    } catch {
      logWarn('[LTI] Dynamic registration: ignoring invalid allowed origin', { value });
    }
  }
  return [...origins];
}

function requireAllowedUrl(value: unknown, label: string, allowed: readonly string[]): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) throw new RegistrationError(`The LMS did not provide its ${label}.`);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new RegistrationError(`The LMS provided an invalid ${label}.`);
  }
  if (!allowed.includes(url.origin) || url.username || url.password) {
    logWarn('[LTI] Dynamic registration: origin not allowed', { label, origin: url.origin });
    throw new RegistrationError(`The ${label} is not on an LMS address this tool accepts.`, 403);
  }
  return raw;
}

/**
 * Rebuild a request-supplied URL so its host comes from the configured list and
 * the rest is re-encoded, never reusing the caller's string for the request.
 */
function pinToAllowedOrigin(value: string, allowed: readonly string[]): string {
  const url = new URL(value);
  const origin = allowed.find((candidate) => candidate === url.origin);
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

async function registerWithPlatform(
  config: DynamicRegistrationConfig,
  allowed: readonly string[],
  req: express.Request
): Promise<{ active: boolean }> {
  const configurationUrl = pinToAllowedOrigin(
    requireAllowedUrl(req.query.openid_configuration, 'configuration address', allowed),
    allowed
  );
  const registrationToken =
    typeof req.query.registration_token === 'string' ? req.query.registration_token.trim() : '';

  const platform = await requestJson(configurationUrl, 'configuration', {
    headers: { Accept: 'application/json' },
  });
  const issuer = requireAllowedUrl(platform.issuer, 'issuer', allowed);
  const authenticationEndpoint = requireAllowedUrl(
    platform.authorization_endpoint,
    'authentication endpoint',
    allowed
  );
  const accesstokenEndpoint = requireAllowedUrl(platform.token_endpoint, 'token endpoint', allowed);
  const keysetUrl = requireAllowedUrl(platform.jwks_uri, 'keyset address', allowed);
  const registrationEndpoint = requireAllowedUrl(
    platform.registration_endpoint,
    'registration endpoint',
    allowed
  );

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

  const lti = config.getProvider();
  const existing = await lti.getPlatform(issuer, clientId);
  const product = safeStr(platform[PLATFORM_CONFIGURATION_CLAIM]?.product_family_code).trim();
  const authorizationServer = safeStr(platform.authorization_server).trim();
  const saved = await lti.registerPlatform(
    {
      url: issuer,
      // Keep a name an admin may have edited when the LMS updates a registration.
      ...(existing ? {} : { name: `${product || 'LMS'} (${new URL(issuer).host})` }),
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

  let active: boolean;
  if (existing) {
    // An update never re-enables a platform an admin switched off.
    active = await saved.platformActive();
  } else {
    active = config.autoActivate === true;
    try {
      await saved.platformActive(active);
    } catch (e) {
      // ltijs treats a platform without a status as active, so don't leave one behind.
      await lti.deletePlatform(issuer, clientId);
      throw e;
    }
  }
  logInfo('[LTI] Platform registered dynamically', {
    issuer,
    clientId,
    active,
    updated: !!existing,
  });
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

/** Express handler for the registration URL. `allowed` must not be empty. */
export function createDynamicRegistrationHandler(
  config: DynamicRegistrationConfig,
  allowed: readonly string[]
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
