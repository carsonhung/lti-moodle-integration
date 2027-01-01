/**
 * Signature check for a legacy launch whose URL may have a query string.
 *
 * RFC 5849 §3.4.1.3 signs the URL's query parameters together with the form
 * body. Consumers differ in practice, so two forms are accepted:
 *
 *  1. Query and body are both signed (the RFC).
 *  2. Only the body is signed. Many consumers copy the query parameters into
 *     the body and sign them once; others leave the query unsigned.
 *
 * The signature does not record whether a pair came from the query or the body.
 * In form 1 a user could therefore swap a signed `?user_id=victim` with the
 * body's own `user_id`, or move a field out of the body to hide it. So form 1
 * refuses LTI/OAuth fields in the query unless the body has the same value.
 */

import {
  verifyOAuth1RequestWithQuery,
  type OAuth1VerifyInput,
  type OAuth1VerifyResult,
} from './oauth1';

const LAUNCH_FIELD =
  /^(oauth_|lti_|lis_|user_|context_|resource_link_|tool_consumer_|launch_presentation_|content_item_|custom_|ext_|roles$|role_scope_mentor$)/;

export interface LaunchSignatureResult extends OAuth1VerifyResult {
  /** Query names the signature does not cover; for logging. */
  unsignedQueryNames?: string[];
}

function parseQuery(requestUrl: string): Array<[string, string]> {
  const start = requestUrl.indexOf('?');
  return start < 0 ? [] : [...new URLSearchParams(requestUrl.slice(start + 1))];
}

/** Consumers disagree on whether `+` in a query is a space; treat both alike. */
const sameValue = (a: string, b: string) => a.replace(/\+/g, ' ') === b.replace(/\+/g, ' ');

/** `input.params` is the form body only; the query is read from `requestUrl`. */
export function verifyLaunchSignature(
  input: OAuth1VerifyInput,
  requestUrl: string
): LaunchSignatureResult {
  const query = parseQuery(requestUrl);
  const bodyOnly = verifyOAuth1RequestWithQuery(input, []);
  if (query.length === 0) return bodyOnly;

  const inBody = (name: string) => Object.prototype.hasOwnProperty.call(input.params, name);

  if (!bodyOnly.ok) {
    const withQuery = verifyOAuth1RequestWithQuery(input, query);
    if (!withQuery.ok) return withQuery;
    const misplaced = query.find(
      ([name, value]) =>
        LAUNCH_FIELD.test(name) && !(inBody(name) && input.params[name] === value)
    );
    if (misplaced) {
      return {
        ok: false,
        error: `Launch field in the query string does not match the form body: ${misplaced[0]}`,
      };
    }
    return withQuery;
  }

  // Only the body is signed. A repeated parameter must still agree with its
  // signed copy. Launch fields are exempt: platforms let their own value win
  // over the link's, and the query value is never used.
  const names = [...new Set(query.map(([name]) => name))];
  const changed = names.find(
    (name) =>
      inBody(name) &&
      !LAUNCH_FIELD.test(name) &&
      !query.some(([n, value]) => n === name && sameValue(value, input.params[name]))
  );
  if (changed !== undefined) {
    return { ok: false, error: `Query parameter differs from its signed copy: ${changed}` };
  }
  return { ...bodyOnly, unsignedQueryNames: names.filter((name) => !inBody(name)) };
}
