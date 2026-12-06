// -----------------------------------------------------------------------------
// GRDF "Mon Espace" client.
//
// GRDF publishes no public API for individuals: the data shown on
// https://monespace.grdf.fr is served by the private JSON endpoints the web app
// itself calls. This client reproduces exactly what a browser does:
//
//   1. GET https://monespace.grdf.fr/ -> the Okta login page, which embeds a
//      `stateToken` in its HTML;
//   2. POST /idp/idx/identify         -> hands over the email, gets a
//      `stateHandle` (Okta Identity Engine pipeline);
//   3. POST /idp/idx/challenge/answer -> hands over the password, gets the
//      `success` URL of the flow;
//   4. GET <success URL>              -> the redirect chain ends on
//      monespace.grdf.fr and drops the `auth_token` cookie;
//   5. GET /api/e-conso/...           -> the JSON endpoints, authenticated by
//      that cookie.
//
// It is therefore a scraper, and GRDF can break it at any time (this is exactly
// what happens to every Gazpar client out there). Failures are surfaced with an
// explicit message rather than swallowed, so the Configuration screen can tell
// the user what to do.
//
// Node 20+ provides `fetch` natively: no HTTP dependency. Cookies are handled
// by our own small jar (see cookieJar.js) since `fetch` ignores them.
// -----------------------------------------------------------------------------

import { createLogger } from '@gladysassistant/integration-sdk';
import { CookieJar } from './cookieJar.js';

const logger = createLogger({ name: 'grdf-client' });

const START_URL = 'https://monespace.grdf.fr/';
const IDENTIFY_URL = 'https://connexion.grdf.fr/idp/idx/identify';
const CHALLENGE_ANSWER_URL = 'https://connexion.grdf.fr/idp/idx/challenge/answer';
const API_BASE_URL = 'https://monespace.grdf.fr/api';

// The endpoints answer differently to a "browser-looking" client; the Okta
// pipeline also expects its own versioned Accept header.
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36';
const OKTA_HEADERS = {
  Accept: 'application/json; okta-version=1.0.0',
  'Content-Type': 'application/json',
};

const REQUEST_TIMEOUT_MS = 30_000;
// Browsers stop at 20; the login chain normally takes four or five hops, so
// anything approaching this is a loop, not a long chain.
const MAX_REDIRECTS = 20;

/**
 * How many times a single request may renew the session before we accept that
 * a fresh login is not the answer and simply wait instead.
 *
 * One is enough now that the login retries internally: renewing twice here
 * meant up to six credential submissions for a single API call, which is a
 * lot to aim at somebody else's authentication endpoint — and a plausible way
 * to get an account throttled.
 */
const MAX_RELOGIN_PER_REQUEST = 1;

/** Consumption datasets exposed by GRDF. */
export const CONSUMPTION_TYPES = {
  // Daily readings, the detailed ones shown in the web app.
  INFORMATIVE: 'informatives',
  // The readings sent to the gas supplier, used for billing.
  PUBLISHED: 'publiees',
};

/**
 * An HTTP error returned by GRDF, carrying the status so callers can react.
 * Transient by nature: `retryable` marks it as worth another attempt.
 */
export class GrdfHttpError extends Error {
  constructor(message, statusCode) {
    super(message);
    this.name = 'GrdfHttpError';
    this.statusCode = statusCode;
    this.retryable = true;
  }
}

/**
 * Login refused (bad credentials, MFA, captcha…): retrying will not help, and
 * repeating a refused password is how an account gets locked. The one
 * exception is flagged with `retryable`: a flow that broke halfway through the
 * Okta round trip did not refuse anything, it just did not finish.
 */
export class GrdfAuthError extends Error {
  constructor(message, { retryable = false } = {}) {
    super(message);
    this.name = 'GrdfAuthError';
    this.retryable = retryable;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A URL fit to appear in a message the user will read.
 *
 * The GRDF login carries its session credentials in the query string — the
 * `stateToken` of the Okta pipeline is one — and our errors surface in the
 * Configuration screen and in the logs. Keep the origin and the path, which
 * carry the whole diagnostic value, and drop the rest.
 */
export function redactUrl(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return String(url).split('?')[0];
  }
}

/**
 * Okta escapes the state token inside the HTML page (`\x2D` for `-`).
 * Decode every `\xNN` sequence rather than the single case we know about.
 */
function decodeHtmlEscapes(value) {
  return value.replace(/\\x([0-9A-Fa-f]{2})/g, (_match, hex) =>
    String.fromCharCode(parseInt(hex, 16)),
  );
}

/**
 * Describe the page GRDF served instead of its login form.
 *
 * "GRDF probably changed its login flow" was a guess, and a bad one: the same
 * symptom covers a page change, a captcha, a throttled account, and a
 * maintenance notice. Whatever we say here is what the next bug report will be
 * made of, so it says what was actually received rather than what we suppose.
 *
 * @param {Response} response the response the HTML came from
 * @param {string} html
 * @returns {string} a one-line description, safe to show and to log
 */
export function describeLoginPage(response, html) {
  const body = typeof html === 'string' ? html : '';
  const facts = [
    `HTTP ${response?.status ?? '?'}`,
    `${body.length} bytes`,
    `type: ${response?.headers?.get?.('content-type') ?? 'unknown'}`,
  ];
  if (response?.url) {
    facts.push(`landed on ${redactUrl(response.url)}`);
  }

  const title = /<title[^>]*>([^<]{1,120})<\/title>/i.exec(body);
  if (title) {
    facts.push(`title: "${title[1].trim()}"`);
  }

  // Markers worth naming, because each points at a different remedy.
  const hints = [];
  if (/captcha/i.test(body)) {
    hints.push('the page mentions a captcha');
  }
  if (/trop de tentatives|too many (requests|attempts)|rate.?limit|verrouill|locked/i.test(body)) {
    hints.push('the page mentions too many attempts or a locked account');
  }
  if (/maintenance|indisponible|momentan/i.test(body)) {
    hints.push('the page mentions maintenance or a temporary outage');
  }
  if (/mot de passe|password|sign.?in|connexion/i.test(body)) {
    hints.push('it does look like a sign-in page, but without the expected token');
  }

  return [facts.join(', '), ...hints].join(' — ');
}

/**
 * Extract the `stateToken` embedded in the login page.
 * Exported for the tests: this regex is the most fragile part of the flow.
 * @param {string} html
 * @param {Response} [response] the response it came from, for the diagnosis
 * @returns {string}
 */
export function extractStateToken(html, response) {
  const match = /"stateToken"\s*:\s*"([^"]+)"/.exec(html);
  if (!match) {
    throw new GrdfAuthError(
      'No login token in the page GRDF served. Either GRDF changed its login flow, or it is not ' +
        `serving us the real login page right now (${describeLoginPage(response, html)}).`,
    );
  }
  return decodeHtmlEscapes(match[1]);
}

/**
 * Best-effort human-readable reason out of an Okta error payload.
 * @param {unknown} body parsed JSON body (may be anything)
 */
export function extractOktaErrorMessage(body) {
  const values = body?.messages?.value;
  if (Array.isArray(values) && values.length > 0 && values[0]?.message) {
    return values.map((entry) => entry.message).join(' ');
  }
  if (typeof body?.errorSummary === 'string') {
    return body.errorSummary;
  }
  return undefined;
}

/**
 * Does this response mean "GRDF did not authenticate the request"? Returns a
 * description of the rejection, or undefined when the response is usable.
 *
 * The three shapes, none of which GRDF labels as an authentication problem:
 *   - 401/403, the honest one, which GRDF rarely uses;
 *   - a redirect, which points at the login page;
 *   - a 200 carrying HTML: the single-page app shell, served by the gateway
 *     for anything it will not answer with data.
 *
 * The HTML body is inspected to tell the two HTML cases apart — a login page
 * means the session is gone, the plain app shell usually means GRDF is having
 * a bad minute. Both are retried, but the log has to say which one it saw.
 *
 * @param {Response} response
 * @param {string} where endpoint and query, for the message
 * @returns {Promise<{ message: string, kind: string }|undefined>}
 */
export async function describeSessionRejection(response, where) {
  if (response.status === 401 || response.status === 403) {
    return {
      kind: 'unauthorized',
      message: `GRDF refused the session on ${where} (HTTP ${response.status})`,
    };
  }

  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get('location');
    return {
      kind: 'redirect',
      // Redacted: a redirect back into the login flow carries session tokens
      // in its query string, and this message reaches the user's screen.
      message: `GRDF redirected ${where} to ${location ? redactUrl(location) : 'an unknown location'} instead of answering: the session was not accepted`,
    };
  }

  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('text/html')) {
    return undefined;
  }

  let body = '';
  try {
    body = await response.text();
  } catch {
    // Unreadable body: the content type is enough to know it is not JSON.
  }
  const looksLikeLogin = /stateToken|connexion\.grdf\.fr|type="password"/.test(body);
  return {
    kind: looksLikeLogin ? 'login-page' : 'app-shell',
    message: looksLikeLogin
      ? `GRDF served the login page on ${where}: the session was not accepted`
      : `GRDF served its HTML app shell on ${where} instead of JSON (${body.length} bytes)`,
  };
}

/**
 * GRDF could not be reached at all: the connection was refused, timed out, or
 * the name did not resolve. Nothing was refused and nothing was served — the
 * request never got there, which is a different problem from a session GRDF
 * rejects, and usually not ours to fix.
 */
export class GrdfNetworkError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = 'GrdfNetworkError';
    this.cause = cause;
    this.retryable = true;
  }
}

/**
 * Turn a thrown `fetch` failure into something a human can act on.
 *
 * `TypeError: fetch failed` says nothing: the useful part is in `cause`, and
 * each code points at a different culprit — the machine's network, DNS, or
 * GRDF itself.
 *
 * @param {unknown} err the error `fetch` threw
 * @param {string} url the URL being fetched
 * @returns {GrdfNetworkError|undefined} undefined when it is not a network failure
 */
export function describeNetworkFailure(err, url) {
  const code = err?.cause?.code ?? err?.code;
  const host = (() => {
    try {
      return new URL(url).host;
    } catch {
      return 'GRDF';
    }
  })();

  const reasons = {
    ECONNREFUSED: `${host} refused the connection`,
    ECONNRESET: `${host} closed the connection`,
    ENOTFOUND: `${host} could not be resolved (DNS)`,
    EAI_AGAIN: `${host} could not be resolved (DNS temporarily unavailable)`,
    ETIMEDOUT: `${host} did not answer in time`,
    EHOSTUNREACH: `no route to ${host} from this machine`,
    ENETUNREACH: `the network is unreachable from this machine`,
    UND_ERR_CONNECT_TIMEOUT: `${host} did not accept the connection in time`,
    UND_ERR_HEADERS_TIMEOUT: `${host} accepted the connection but sent no answer`,
    UND_ERR_SOCKET: `the connection to ${host} broke`,
  };

  if (reasons[code]) {
    return new GrdfNetworkError(
      `Could not reach GRDF: ${reasons[code]} (${code}). ` +
        'This is a connection problem between this machine and GRDF, not a refused login.',
      err,
    );
  }
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
    return new GrdfNetworkError(`Could not reach GRDF: ${host} took too long to answer.`, err);
  }
  // A TypeError from fetch with no recognizable cause is still a transport
  // failure: undici wraps everything that went wrong before a response.
  if (err instanceof TypeError) {
    return new GrdfNetworkError(
      `Could not reach GRDF: the request to ${host} failed before any answer` +
        `${code ? ` (${code})` : ''}.`,
      err,
    );
  }
  return undefined;
}

/**
 * Bounds of the `nbJours` of the GRDF weather endpoint. pygazpar keeps it
 * between 10 and 730 "to avoid HTTP 500 errors"; the same bounds here. A pass
 * that brings one new reading therefore still asks for ten days.
 */
export const MIN_TEMPERATURE_DAYS = 10;
export const MAX_TEMPERATURE_DAYS = 730;

/**
 * The weather series as `{ 'YYYY-MM-DD': number }`. GRDF answers an object
 * keyed by day, and an empty array for an empty period; keys carrying a time
 * part and null days are tolerated, anything else is dropped rather than
 * trusted.
 * @param {unknown} body
 * @returns {Record<string, number>}
 */
export function parseTemperatures(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return {};
  }
  const temperatures = {};
  for (const [key, value] of Object.entries(body)) {
    const day = /^(\d{4}-\d{2}-\d{2})/.exec(key)?.[1];
    if (!day || value === null || value === undefined || value === '') {
      continue;
    }
    const number = Number(value);
    if (Number.isFinite(number)) {
      temperatures[day] = number;
    }
  }
  return temperatures;
}

export class GrdfClient {
  /**
   * @param {{ email: string, password: string, retryCount?: number, retryDelayMs?: number }} options
   */
  constructor({
    email,
    password,
    retryCount = 4,
    retryDelayMs = 2000,
    loginRetryCount = 3,
    // Logins are spaced far more generously than API calls: replaying the
    // whole Okta pipeline seconds after it failed looks like a brute force,
    // and the failures we have seen need time to settle anyway.
    loginRetryDelayMs = 10000,
  }) {
    this.email = email;
    this.password = password;
    this.retryCount = retryCount;
    this.retryDelayMs = retryDelayMs;
    this.loginRetryCount = loginRetryCount;
    this.loginRetryDelayMs = loginRetryDelayMs;
    this.jar = new CookieJar();
    this.loggedIn = false;
    /** In-flight login, so concurrent calls share one flow. @type {Promise<void>|undefined} */
    this.loginPromise = undefined;
  }

  /** Are we holding a session? (no server round-trip) */
  isLoggedIn() {
    return this.loggedIn;
  }

  /** Drop the session; the next call logs in again. */
  logout() {
    this.jar.clear();
    this.loggedIn = false;
  }

  /**
   * Run the full browser login flow and keep the resulting session cookies.
   * Idempotent, and safe to call concurrently: parallel callers (several
   * meters polled at once) share the same in-flight flow instead of racing
   * three logins through the Okta pipeline.
   */
  async login() {
    if (this.loggedIn) {
      return;
    }
    if (!this.loginPromise) {
      this.loginPromise = this.#loginWithRetry().finally(() => {
        this.loginPromise = undefined;
      });
    }
    await this.loginPromise;
  }

  /**
   * Run the login flow, retrying the transient failures.
   *
   * A login that dies in the middle of the Okta round trip — a redirect chain
   * that will not converge, an HTTP error on one of its hops — is usually the
   * kind of thing a fresh attempt clears. Without a retry here, one such
   * hiccup costs a whole refresh cycle: the failure propagates out of `get()`,
   * the synchronization is abandoned, and nothing tries again until the next
   * scheduled pass, hours later.
   *
   * Credential failures are NOT retried: a wrong password or an account
   * asking for a second factor will not fix itself, and hammering the login
   * of somebody else's website with credentials it just refused is exactly
   * how an account gets locked.
   */
  async #loginWithRetry() {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await this.#login();
        return;
      } catch (err) {
        if (!err?.retryable || attempt >= this.loginRetryCount) {
          throw err;
        }
        const delay = this.loginRetryDelayMs * attempt;
        logger.warn(
          `Login attempt ${attempt}/${this.loginRetryCount} failed (${err.message}). ` +
            `Retrying in ${Math.round(delay / 1000)}s`,
        );
        await sleep(delay);
      }
    }
  }

  async #login() {
    if (!this.email || !this.password) {
      throw new GrdfAuthError('Email and password are required to connect to GRDF.');
    }

    // Start from an empty jar. A previous attempt that failed halfway leaves
    // cookies behind — a half-open Okta pipeline, a stale session — and
    // presenting those to a fresh login is what makes GRDF bounce us between
    // its login page and its redirect endpoint until we give up. A login is a
    // new session by definition.
    this.jar.clear();

    logger.debug('Login step 1/4: loading the GRDF login page');
    const startResponse = await this.#fetch(START_URL);
    if (!startResponse.ok) {
      throw new GrdfHttpError(
        `GRDF login page returned HTTP ${startResponse.status}`,
        startResponse.status,
      );
    }
    const stateToken = extractStateToken(await startResponse.text(), startResponse);

    // The login page sets this one from JavaScript; the pipeline expects it.
    this.jar.set('ln', this.email, { domain: 'grdf.fr' });

    logger.debug('Login step 2/4: identifying the account');
    const identifyBody = await this.#postJson(IDENTIFY_URL, {
      identifier: this.email,
      stateHandle: stateToken,
    });
    const stateHandle = identifyBody?.stateHandle;
    if (!stateHandle) {
      throw new GrdfAuthError(
        'GRDF did not return a login state handle. The account may be unknown, or the login flow changed.',
      );
    }

    logger.debug('Login step 3/4: answering the password challenge');
    const challengeBody = await this.#postJson(CHALLENGE_ANSWER_URL, {
      credentials: { passcode: this.password },
      stateHandle,
    });
    const successUrl = challengeBody?.success?.href;
    if (!successUrl) {
      // A `remediation` block instead of `success` means GRDF wants another
      // step (one-time code, captcha…), which this integration cannot answer.
      throw new GrdfAuthError(
        'GRDF did not complete the login after the password. Check your credentials, and note that ' +
          'accounts asking for an additional verification step (one-time code, captcha) are not supported.',
      );
    }

    logger.debug('Login step 4/4: following the session redirect');
    const redirectResponse = await this.#fetch(successUrl);
    if (!redirectResponse.ok) {
      throw new GrdfHttpError(
        `GRDF session redirect returned HTTP ${redirectResponse.status}`,
        redirectResponse.status,
      );
    }

    if (!this.jar.get('auth_token')) {
      // The credentials were accepted (we got this far) but the redirect chain
      // ended somewhere that set no session: not a refusal, a flow that did
      // not finish. Worth another attempt.
      throw new GrdfAuthError(
        'GRDF did not deliver an authentication cookie at the end of the login flow.',
        { retryable: true },
      );
    }

    this.loggedIn = true;
    await this.#warmUpSession();
    logger.info('Logged in to GRDF');
  }

  /**
   * Call `whoami` once, the way the web app does right after signing in.
   *
   * Best effort, and deliberately outside `get()`: the point is to let the
   * gateway finish setting up the session before we ask it for data, not to
   * check anything. Failures are logged and ignored — `get()` renews the
   * session on its own if this was not enough — and going through `get()`
   * would make a login trigger a login.
   */
  async #warmUpSession() {
    try {
      const response = await this.#fetch(`${API_BASE_URL}/e-connexion/users/whoami`, {
        headers: { Accept: 'application/json', domain: 'grdf.fr' },
        followRedirects: false,
      });
      logger.debug(
        `Session warm-up: HTTP ${response.status} (${response.headers.get('content-type') ?? 'no content type'})`,
      );
    } catch (err) {
      logger.debug(`Session warm-up failed, continuing anyway: ${err.message}`);
    }
  }

  /**
   * Authenticated GET on the GRDF API, returning the parsed JSON.
   *
   * GRDF never says "your session is not valid" plainly. It is a single-page
   * app behind a gateway, so a request it does not authenticate comes back
   * either as a redirect to the login page or as the app's own HTML shell with
   * a 200 — never as a clean 401. Three answers therefore mean "log in again":
   * 401/403, a redirect, and the HTML shell.
   *
   * That is why redirects are NOT followed here (unlike during the login):
   * following them turns an explicit "go and authenticate" into an opaque
   * HTML page, and the reason for the failure is lost.
   *
   * @param {string} endpoint path under /api, e.g. '/e-conso/pce'
   * @param {Record<string, string|number|boolean>} params query string
   */
  async get(endpoint, params = {}) {
    await this.login();

    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      search.append(key, String(value));
    }
    const query = search.toString();
    const url = `${API_BASE_URL}${endpoint}${query ? `?${query}` : ''}`;
    const where = `${endpoint}${query ? `?${query}` : ''}`;

    let lastError;
    let reloginCount = 0;

    for (let attempt = 1; attempt <= this.retryCount; attempt += 1) {
      let response;
      try {
        response = await this.#fetch(url, {
          headers: { Accept: 'application/json', domain: 'grdf.fr' },
          followRedirects: false,
        });
      } catch (err) {
        // GRDF unreachable: nothing was refused, the request never arrived.
        // Worth a couple of tries — an outage then fails the pass, which is
        // the honest outcome, and the next scheduled one tries again.
        if (!(err instanceof GrdfNetworkError) || attempt === this.retryCount) {
          throw err;
        }
        lastError = err;
        const delay = this.retryDelayMs * attempt;
        logger.warn(
          `${err.message} Retrying in ${Math.round(delay / 1000)}s (attempt ${attempt}/${this.retryCount})`,
        );
        await sleep(delay);
        continue;
      }

      const rejection = await describeSessionRejection(response, where);

      if (!rejection) {
        if (!response.ok) {
          throw new GrdfHttpError(
            `GRDF answered HTTP ${response.status} on ${where}`,
            response.status,
          );
        }
        return response.json();
      }

      lastError = new GrdfHttpError(rejection.message, response.status);

      if (attempt === this.retryCount) {
        break;
      }

      // Retrying the very same session against a gateway that just refused it
      // leads nowhere: renew it first, and only fall back to plain waiting
      // once we have proven a fresh session does not help either.
      if (reloginCount < MAX_RELOGIN_PER_REQUEST) {
        reloginCount += 1;
        logger.warn(
          `${rejection.message}. Logging in again (attempt ${attempt}/${this.retryCount})`,
        );
        this.logout();
        await this.login();
      } else {
        const delay = this.retryDelayMs * attempt;
        logger.warn(
          `${rejection.message}. Retrying in ${Math.round(delay / 1000)}s (attempt ${attempt}/${this.retryCount})`,
        );
        await sleep(delay);
      }
    }

    throw lastError ?? new GrdfHttpError(`GRDF request failed on ${where}`, 500);
  }

  /**
   * List of the PCE (metering points) the account has access to.
   * @param {boolean} details include the technical/contract details
   */
  async getPceList(details = false) {
    const body = await this.get('/e-conso/pce', { details });
    if (!Array.isArray(body)) {
      throw new GrdfHttpError('Unexpected response for the PCE list (an array was expected)', 200);
    }
    return body;
  }

  /**
   * Daily consumption readings of one or more PCE.
   * @param {{ pceList: string[], startDate: string, endDate: string, type?: string }} options
   *   dates are `YYYY-MM-DD`
   * @returns {Promise<Record<string, { releves?: unknown[] }>>} keyed by PCE id
   */
  async getConsumption({ pceList, startDate, endDate, type = CONSUMPTION_TYPES.INFORMATIVE }) {
    const body = await this.get(`/e-conso/pce/consommation/${type}`, {
      dateDebut: startDate,
      dateFin: endDate,
      // GRDF expects the bracketed, comma-joined form.
      'pceList[]': pceList.join(','),
    });
    // No data for the period comes back as an empty array, not an empty object.
    if (Array.isArray(body)) {
      return {};
    }
    return body ?? {};
  }

  /**
   * Daily outside temperatures GRDF attaches to a metering point. Used as a
   * fallback: the readings themselves carry a `temperature`, but it is often
   * null while this endpoint still answers.
   * @param {{ pce: string, endDate: string, days: number }} options
   * @returns {Promise<Record<string, number>>} temperature keyed by `YYYY-MM-DD`
   */
  async getTemperatures({ pce, endDate, days }) {
    const body = await this.get(`/e-conso/pce/${encodeURIComponent(pce)}/meteo`, {
      dateFinPeriode: endDate,
      nbJours: Math.min(Math.max(Math.round(days), MIN_TEMPERATURE_DAYS), MAX_TEMPERATURE_DAYS),
    });
    return parseTemperatures(body);
  }

  /** POST a JSON payload to the Okta pipeline and return the parsed answer. */
  async #postJson(url, payload) {
    const response = await this.#fetch(url, {
      method: 'POST',
      headers: OKTA_HEADERS,
      body: JSON.stringify(payload),
    });

    let body;
    try {
      body = await response.json();
    } catch {
      body = undefined;
    }

    if (!response.ok) {
      const reason = extractOktaErrorMessage(body);
      throw new GrdfAuthError(
        `GRDF login refused (HTTP ${response.status})${reason ? `: ${reason}` : ''}`,
      );
    }
    return body;
  }

  /**
   * `fetch` with the cookie jar plugged in.
   *
   * Redirects are followed by hand (`redirect: 'manual'`): the session cookies
   * are set on the intermediate hops of the login chain, and the automatic
   * redirect handling of `fetch` would drop them.
   *
   * `followRedirects: false` returns the 3xx as-is — what the API calls want,
   * where a redirect is the diagnosis, not a step to walk through.
   */
  async #fetch(url, { followRedirects = true, ...options } = {}) {
    let currentUrl = url;
    let currentOptions = options;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const cookieHeader = this.jar.header(currentUrl);
      let response;
      try {
        response = await fetch(currentUrl, {
          ...currentOptions,
          redirect: 'manual',
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          headers: {
            'User-Agent': USER_AGENT,
            ...(currentOptions.headers ?? {}),
            ...(cookieHeader ? { Cookie: cookieHeader } : {}),
          },
        });
      } catch (err) {
        // `TypeError: fetch failed` on its own tells the user nothing, and it
        // used to travel all the way up: say what actually failed, and mark it
        // retryable so a blip does not cost a whole refresh cycle.
        const networkError = describeNetworkFailure(err, currentUrl);
        if (networkError) {
          throw networkError;
        }
        throw err;
      }

      this.jar.storeFromResponse(currentUrl, response);

      const location = response.headers.get('location');
      if (followRedirects && response.status >= 300 && response.status < 400 && location) {
        currentUrl = new URL(location, currentUrl).toString();
        // A redirect always continues as a GET without the original body.
        currentOptions = { ...currentOptions, method: 'GET', body: undefined };
        continue;
      }

      return response;
    }

    // A loop here means GRDF keeps sending us back to authenticate: the
    // session cookie it just set is not being accepted. Nothing to retry
    // inside this call — the caller renews the session from scratch.
    // The named URL is where the chain STARTED, not where it turns in circles:
    // an Okta round trip legitimately walks several hosts, so the last hop is
    // the informative one.
    throw new GrdfHttpError(
      `GRDF sent ${redactUrl(url)} through ${MAX_REDIRECTS} redirects without ever landing on a page ` +
        `(last hop: ${redactUrl(currentUrl)}): it would not settle on the session it had just created.`,
      508,
    );
  }
}
