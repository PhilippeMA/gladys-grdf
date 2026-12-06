// -----------------------------------------------------------------------------
// Tests of the GRDF client, with `fetch` stubbed by a tiny router.
//
// The login flow is the part that breaks whenever GRDF changes its website, so
// it is worth pinning down: what we send, in which order, and how each failure
// is reported to the user.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CONSUMPTION_TYPES,
  GrdfAuthError,
  GrdfClient,
  GrdfHttpError,
  GrdfNetworkError,
  describeLoginPage,
  describeNetworkFailure,
  extractOktaErrorMessage,
  extractStateToken,
  redactUrl,
  parseTemperatures,
} from '../src/grdf/client.js';

/** Hop ceiling of the client, mirrored here to build a chain that exceeds it. */
const MAX_REDIRECTS = 20;

const LOGIN_PAGE_HTML = `<!doctype html><html><head><script>
  var oktaData = {"signIn":{"stateToken":"02.id.abc\\x2Ddef\\x2D123"}};
</script></head><body></body></html>`;

function jsonResponse(body, { status = 200, cookies = [] } = {}) {
  const headers = new Headers({ 'content-type': 'application/json' });
  for (const cookie of cookies) {
    headers.append('set-cookie', cookie);
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function htmlResponse(body, { status = 200, cookies = [] } = {}) {
  const headers = new Headers({ 'content-type': 'text/html; charset=utf-8' });
  for (const cookie of cookies) {
    headers.append('set-cookie', cookie);
  }
  return new Response(body, { status, headers });
}

function redirectResponse(location, { cookies = [] } = {}) {
  const headers = new Headers({ location });
  for (const cookie of cookies) {
    headers.append('set-cookie', cookie);
  }
  return new Response(null, { status: 302, headers });
}

/**
 * Install a fake `fetch` routing on the request URL. Each route is a function
 * receiving `(url, options, callIndex)` and returning a Response.
 */
function stubFetch(t, routes) {
  const calls = [];
  const counters = new Map();
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url, options });
    const route = Object.entries(routes).find(([pattern]) => url.startsWith(pattern));
    if (!route) {
      throw new Error(`Unexpected request: ${url}`);
    }
    const [pattern, handler] = route;
    const index = counters.get(pattern) ?? 0;
    counters.set(pattern, index + 1);
    return handler(url, options, index);
  };
  return calls;
}

/** The happy-path routes of the whole login flow. */
function loginRoutes(overrides = {}) {
  return {
    'https://monespace.grdf.fr/accueil': () =>
      htmlResponse('<html>logged in</html>', { cookies: ['auth_token=the-token; Path=/'] }),
    // The session warm-up the client runs at the end of every login.
    'https://monespace.grdf.fr/api/e-connexion/users/whoami': () => jsonResponse({ id: 1 }),
    'https://monespace.grdf.fr/api': () => jsonResponse([]),
    'https://monespace.grdf.fr/': () =>
      htmlResponse(LOGIN_PAGE_HTML, { cookies: ['JSESSIONID=abc; Path=/'] }),
    'https://connexion.grdf.fr/idp/idx/identify': () => jsonResponse({ stateHandle: 'handle-1' }),
    'https://connexion.grdf.fr/idp/idx/challenge/answer': () =>
      jsonResponse({ success: { href: 'https://connexion.grdf.fr/login/token/redirect' } }),
    'https://connexion.grdf.fr/login/token/redirect': () =>
      redirectResponse('https://monespace.grdf.fr/accueil'),
    ...overrides,
  };
}

/** How many full login flows the recorded calls contain. */
function logins(calls) {
  return calls.filter((call) => call.url.endsWith('/idp/idx/identify')).length;
}

function createClient(overrides = {}) {
  return new GrdfClient({
    email: 'user@example.com',
    password: 'secret',
    retryDelayMs: 0,
    ...overrides,
  });
}

test('extractStateToken reads the token out of the login page and unescapes it', () => {
  assert.equal(extractStateToken(LOGIN_PAGE_HTML), '02.id.abc-def-123');
});

test('extractStateToken fails loudly when GRDF changes its login page', () => {
  assert.throws(() => extractStateToken('<html>nothing here</html>'), GrdfAuthError);
});

test('extractOktaErrorMessage digs the reason out of the error payloads', () => {
  assert.equal(
    extractOktaErrorMessage({ messages: { value: [{ message: 'Bad password' }] } }),
    'Bad password',
  );
  assert.equal(extractOktaErrorMessage({ errorSummary: 'Account locked' }), 'Account locked');
  assert.equal(extractOktaErrorMessage({}), undefined);
  assert.equal(extractOktaErrorMessage(undefined), undefined);
});

test('the login walks the four steps and keeps the session cookie', async (t) => {
  const calls = stubFetch(t, loginRoutes());
  const client = createClient();

  await client.login();

  assert.equal(client.isLoggedIn(), true);
  assert.deepEqual(
    calls.map((call) => new URL(call.url).pathname),
    [
      '/',
      '/idp/idx/identify',
      '/idp/idx/challenge/answer',
      '/login/token/redirect',
      '/accueil',
      '/api/e-connexion/users/whoami',
    ],
  );

  // The email is handed over first, the password only afterwards.
  assert.deepEqual(JSON.parse(calls[1].options.body), {
    identifier: 'user@example.com',
    stateHandle: '02.id.abc-def-123',
  });
  assert.deepEqual(JSON.parse(calls[2].options.body), {
    credentials: { passcode: 'secret' },
    stateHandle: 'handle-1',
  });
  // The `ln` cookie the login page sets from JavaScript is sent too.
  assert.match(calls[1].options.headers.Cookie, /ln=user@example\.com/);
  // The session cookie collected on the redirect is kept for the API calls.
  assert.equal(client.jar.get('auth_token'), 'the-token');
});

test('logging in twice reuses the session', async (t) => {
  const calls = stubFetch(t, loginRoutes());
  const client = createClient();

  await client.login();
  await client.login();

  assert.equal(calls.length, 6);
});

test('concurrent logins share a single flow', async (t) => {
  const calls = stubFetch(t, loginRoutes());
  const client = createClient();

  await Promise.all([client.login(), client.login(), client.login()]);

  assert.equal(calls.length, 6);
});

test('a rejected password is reported with the reason GRDF gave', async (t) => {
  stubFetch(
    t,
    loginRoutes({
      'https://connexion.grdf.fr/idp/idx/challenge/answer': () =>
        jsonResponse(
          { messages: { value: [{ message: 'Mot de passe incorrect' }] } },
          { status: 401 },
        ),
    }),
  );
  const client = createClient();

  await assert.rejects(client.login(), (err) => {
    assert.ok(err instanceof GrdfAuthError);
    assert.match(err.message, /HTTP 401/);
    assert.match(err.message, /Mot de passe incorrect/);
    return true;
  });
  assert.equal(client.isLoggedIn(), false);
});

test('an account asking for a second factor gets an explicit message', async (t) => {
  stubFetch(
    t,
    loginRoutes({
      // Okta answers 200 with a `remediation` block instead of `success`.
      'https://connexion.grdf.fr/idp/idx/challenge/answer': () =>
        jsonResponse({ remediation: { value: [{ name: 'challenge-authenticator' }] } }),
    }),
  );

  await assert.rejects(createClient().login(), (err) => {
    assert.ok(err instanceof GrdfAuthError);
    assert.match(err.message, /verification step/);
    return true;
  });
});

test('a login that ends without the session cookie is not silently accepted', async (t) => {
  stubFetch(
    t,
    loginRoutes({
      'https://monespace.grdf.fr/accueil': () => htmlResponse('<html>no cookie</html>'),
    }),
  );

  await assert.rejects(createClient().login(), GrdfAuthError);
});

test('missing credentials never reach the network', async (t) => {
  const calls = stubFetch(t, loginRoutes());
  await assert.rejects(new GrdfClient({ email: '', password: '' }).login(), GrdfAuthError);
  assert.equal(calls.length, 0);
});

test('a consumption request carries the dates and the bracketed PCE list', async (t) => {
  const calls = stubFetch(t, {
    ...loginRoutes(),
    'https://monespace.grdf.fr/api': () => jsonResponse({ '012': { releves: [] } }),
  });
  const client = createClient();

  const body = await client.getConsumption({
    pceList: ['012', '345'],
    startDate: '2026-08-01',
    endDate: '2026-08-07',
  });

  assert.deepEqual(body, { '012': { releves: [] } });
  const apiCall = calls.at(-1);
  const url = new URL(apiCall.url);
  assert.equal(url.pathname, `/api/e-conso/pce/consommation/${CONSUMPTION_TYPES.INFORMATIVE}`);
  assert.equal(url.searchParams.get('dateDebut'), '2026-08-01');
  assert.equal(url.searchParams.get('dateFin'), '2026-08-07');
  assert.equal(url.searchParams.get('pceList[]'), '012,345');
  assert.equal(apiCall.options.headers.domain, 'grdf.fr');
  assert.match(apiCall.options.headers.Cookie, /auth_token=the-token/);
});

test('an empty period comes back as an empty object, not an array', async (t) => {
  stubFetch(t, { ...loginRoutes(), 'https://monespace.grdf.fr/api': () => jsonResponse([]) });

  const body = await createClient().getConsumption({
    pceList: ['012'],
    startDate: '2026-08-01',
    endDate: '2026-08-07',
  });

  assert.deepEqual(body, {});
});

test('the HTML app shell is treated as a refused session: renew, then replay', async (t) => {
  const calls = stubFetch(t, {
    ...loginRoutes(),
    'https://monespace.grdf.fr/api': (_url, _options, index) =>
      index === 0 ? htmlResponse('<html>app shell</html>') : jsonResponse([{ pce: '012' }]),
  });

  const pces = await createClient().getPceList();

  assert.deepEqual(pces, [{ pce: '012' }]);
  // Retrying the same refused session leads nowhere: a fresh login happened.
  assert.equal(logins(calls), 2);
});

test('the login page served on an API call says the session was refused', async (t) => {
  stubFetch(t, {
    ...loginRoutes(),
    'https://monespace.grdf.fr/api': () => htmlResponse(LOGIN_PAGE_HTML),
  });

  await assert.rejects(createClient({ retryCount: 2 }).getPceList(), (err) => {
    assert.ok(err instanceof GrdfHttpError);
    assert.match(err.message, /login page/);
    assert.match(err.message, /session was not accepted/);
    return true;
  });
});

test('an endpoint that never answers JSON gives up with a clear error', async (t) => {
  stubFetch(t, {
    ...loginRoutes(),
    'https://monespace.grdf.fr/api': () => htmlResponse('<html>app shell</html>'),
  });

  await assert.rejects(createClient({ retryCount: 2 }).getPceList(), (err) => {
    assert.ok(err instanceof GrdfHttpError);
    assert.match(err.message, /HTML app shell/);
    return true;
  });
});

test('a redirect on an API call is diagnosed, not followed into an HTML page', async (t) => {
  const calls = stubFetch(t, {
    ...loginRoutes(),
    'https://monespace.grdf.fr/api': (_url, _options, index) =>
      index === 0
        ? redirectResponse('https://connexion.grdf.fr/oauth2/authorize')
        : jsonResponse([{ pce: '012' }]),
  });

  const pces = await createClient().getPceList();

  assert.deepEqual(pces, [{ pce: '012' }]);
  assert.equal(logins(calls), 2);
  // The redirect target was never fetched: it is the diagnosis, not a step.
  assert.equal(calls.filter((call) => call.url.includes('/oauth2/authorize')).length, 0);
});

test('a session refused for good stops after a bounded number of logins', async (t) => {
  const calls = stubFetch(t, {
    ...loginRoutes(),
    'https://monespace.grdf.fr/api': () => redirectResponse('https://connexion.grdf.fr/login'),
  });

  await assert.rejects(createClient({ retryCount: 4 }).getPceList(), (err) => {
    assert.match(err.message, /redirected/);
    return true;
  });
  // The initial login plus one renewal, then plain waits: renewing more often
  // than that only aims more credential submissions at somebody else's
  // authentication endpoint.
  assert.equal(logins(calls), 2);
});

test('an expired session triggers a new login and the call is replayed', async (t) => {
  const calls = stubFetch(t, {
    ...loginRoutes(),
    'https://monespace.grdf.fr/api': (_url, _options, index) =>
      index === 0
        ? jsonResponse({ message: 'expired' }, { status: 401 })
        : jsonResponse([{ pce: '012' }]),
  });
  const client = createClient();

  const pces = await client.getPceList();

  assert.deepEqual(pces, [{ pce: '012' }]);
  // Two full login flows: the initial one and the one after the 401.
  assert.equal(logins(calls), 2);
});

test('a server error is surfaced with its status code', async (t) => {
  stubFetch(t, {
    ...loginRoutes(),
    'https://monespace.grdf.fr/api': () => jsonResponse({ error: 'boom' }, { status: 500 }),
  });

  await assert.rejects(createClient().getPceList(), (err) => {
    assert.ok(err instanceof GrdfHttpError);
    assert.equal(err.statusCode, 500);
    return true;
  });
});

test('an unexpected payload for the PCE list is rejected', async (t) => {
  stubFetch(t, {
    ...loginRoutes(),
    'https://monespace.grdf.fr/api': () => jsonResponse({ not: 'an array' }),
  });

  await assert.rejects(createClient().getPceList(), GrdfHttpError);
});

test('the temperature window is clamped to what GRDF accepts', async (t) => {
  const calls = stubFetch(t, {
    ...loginRoutes(),
    'https://monespace.grdf.fr/api': () => jsonResponse({ '2026-08-01': 18.4 }),
  });
  const client = createClient();

  const temperatures = await client.getTemperatures({
    pce: '012',
    endDate: '2026-08-07',
    days: 5000,
  });

  assert.deepEqual(temperatures, { '2026-08-01': 18.4 });
  const url = new URL(calls.at(-1).url);
  assert.equal(url.pathname, '/api/e-conso/pce/012/meteo');
  assert.equal(url.searchParams.get('nbJours'), '730');
});

test('a short temperature window still asks GRDF for ten days', async (t) => {
  // Below ten days the endpoint fails (pygazpar's experience): a pass that
  // brings a single new reading must not ask for one day.
  const calls = stubFetch(t, {
    ...loginRoutes(),
    'https://monespace.grdf.fr/api': () => jsonResponse({}),
  });
  await createClient().getTemperatures({ pce: '012', endDate: '2026-08-05', days: 1 });
  assert.equal(new URL(calls.at(-1).url).searchParams.get('nbJours'), '10');
});

test('parseTemperatures keeps the usable days and nothing else', () => {
  assert.deepEqual(
    parseTemperatures({
      '2026-08-01': 18.4,
      '2026-08-02T00:00:00+02:00': '17.5',
      '2026-08-03': null,
      '2026-08-04': 'n/a',
      junk: 3,
    }),
    { '2026-08-01': 18.4, '2026-08-02': 17.5 },
  );
  // An empty period comes back as an empty array.
  assert.deepEqual(parseTemperatures([]), {});
  assert.deepEqual(parseTemperatures(null), {});
});

test('logout forces the next call to log in again', async (t) => {
  const calls = stubFetch(t, loginRoutes());
  const client = createClient();

  await client.login();
  client.logout();
  assert.equal(client.isLoggedIn(), false);
  assert.equal(client.jar.get('auth_token'), undefined);

  await client.login();
  assert.equal(calls.filter((call) => call.url.endsWith('/idp/idx/identify')).length, 2);
});

test('redactUrl keeps the diagnosis and drops the credentials', () => {
  // The Okta stateToken lives in the query string, and these messages are
  // shown to the user and written to the logs.
  assert.equal(
    redactUrl('https://connexion.grdf.fr/login/token/redirect?stateToken=02.id.secret'),
    'https://connexion.grdf.fr/login/token/redirect',
  );
  assert.equal(
    redactUrl('https://monespace.grdf.fr/api/e-conso/pce'),
    'https://monespace.grdf.fr/api/e-conso/pce',
  );
  assert.equal(redactUrl('not a url?token=secret'), 'not a url');
});

test('a redirect loop is reported without leaking the session token', async (t) => {
  stubFetch(t, {
    ...loginRoutes(),
    // The endpoint bounces back to itself, forever.
    'https://connexion.grdf.fr/login/token/redirect': () =>
      redirectResponse('https://connexion.grdf.fr/login/token/redirect?stateToken=02.id.secret'),
  });

  await assert.rejects(createClient({ loginRetryCount: 1 }).login(), (err) => {
    assert.match(err.message, /redirects without ever landing/);
    assert.doesNotMatch(err.message, /stateToken/, 'the token must never reach the message');
    assert.doesNotMatch(err.message, /02\.id\.secret/);
    return true;
  });
});

test('a redirect answered on an API call is reported without its query string', async (t) => {
  stubFetch(t, {
    ...loginRoutes(),
    'https://monespace.grdf.fr/api': () =>
      redirectResponse('https://connexion.grdf.fr/oauth2/authorize?state=02.id.secret'),
  });

  await assert.rejects(createClient({ retryCount: 1 }).getPceList(), (err) => {
    assert.match(err.message, /oauth2\/authorize/);
    assert.doesNotMatch(err.message, /02\.id\.secret/);
    return true;
  });
});

test('a login starts from an empty jar, never on the leftovers of a failed one', async (t) => {
  const calls = stubFetch(t, loginRoutes());
  const client = createClient();

  // A previous attempt died halfway and left a stale session behind.
  client.jar.set('auth_token', 'stale', { domain: 'grdf.fr' });
  client.jar.set('JSESSIONID', 'half-open-pipeline', { domain: 'grdf.fr' });

  await client.login();

  // The very first request of the flow carried none of it: presenting a stale
  // session is what makes GRDF bounce between its login page and its redirect.
  assert.equal(calls[0].options.headers.Cookie, undefined);
  assert.equal(client.jar.get('auth_token'), 'the-token');
});

test('a login whose redirect chain will not converge is retried, then succeeds', async (t) => {
  // The failure reported in production: the password is accepted, then the
  // Okta round trip never lands on a page that sets the session. A fresh
  // attempt usually clears it — without a retry, one hiccup costs a whole
  // refresh cycle.
  const calls = stubFetch(t, {
    ...loginRoutes(),
    // The first attempt never converges (it burns the whole hop budget);
    // the second one goes straight through, as a retry usually does.
    'https://connexion.grdf.fr/login/token/redirect': (_url, _options, index) =>
      index <= MAX_REDIRECTS
        ? redirectResponse('https://connexion.grdf.fr/login/token/redirect')
        : redirectResponse('https://monespace.grdf.fr/accueil'),
  });
  const client = createClient();

  await client.login();

  assert.equal(client.isLoggedIn(), true);
  assert.equal(logins(calls), 2, 'the whole flow was replayed');
});

test('the redirect-loop error names the last hop, not only the entry point', async (t) => {
  stubFetch(t, {
    ...loginRoutes(),
    'https://connexion.grdf.fr/login/token/redirect': () =>
      redirectResponse('https://connexion.grdf.fr/oauth2/authorize?state=02.id.secret'),
    'https://connexion.grdf.fr/oauth2/authorize': () =>
      redirectResponse('https://connexion.grdf.fr/login/token/redirect'),
  });

  await assert.rejects(createClient({ loginRetryCount: 1 }).login(), (err) => {
    assert.match(err.message, /redirects without ever landing/);
    assert.match(err.message, /last hop/);
    assert.doesNotMatch(err.message, /02\.id\.secret/, 'no token leaks into the message');
    return true;
  });
});

test('a refused password is never retried: that is how accounts get locked', async (t) => {
  const calls = stubFetch(
    t,
    loginRoutes({
      'https://connexion.grdf.fr/idp/idx/challenge/answer': () =>
        jsonResponse(
          { messages: { value: [{ message: 'Mot de passe incorrect' }] } },
          { status: 401 },
        ),
    }),
  );

  await assert.rejects(createClient().login(), GrdfAuthError);
  assert.equal(logins(calls), 1, 'the credentials were presented exactly once');
});

test('an account asking for a second factor is not retried either', async (t) => {
  const calls = stubFetch(
    t,
    loginRoutes({
      'https://connexion.grdf.fr/idp/idx/challenge/answer': () =>
        jsonResponse({ remediation: { value: [{ name: 'challenge-authenticator' }] } }),
    }),
  );

  await assert.rejects(createClient().login(), GrdfAuthError);
  assert.equal(logins(calls), 1);
});

test('a login that ends without a session cookie is retried', async (t) => {
  const calls = stubFetch(t, {
    ...loginRoutes(),
    'https://monespace.grdf.fr/accueil': (_url, _options, index) =>
      index === 0
        ? htmlResponse('<html>no cookie</html>')
        : htmlResponse('<html>ok</html>', { cookies: ['auth_token=the-token; Path=/'] }),
  });
  const client = createClient();

  await client.login();

  assert.equal(client.isLoggedIn(), true);
  assert.equal(logins(calls), 2);
});

test('a login page without its token is described, not guessed about', () => {
  // "GRDF probably changed its login flow" was a guess covering four very
  // different causes. The message now carries what was actually received.
  const response = new Response('', {
    status: 200,
    headers: { 'content-type': 'text/html' },
  });
  const html =
    '<html><head><title>Trop de tentatives</title></head><body>Veuillez réessayer plus tard</body></html>';

  const description = describeLoginPage(response, html);

  assert.match(description, /HTTP 200/);
  assert.match(description, /bytes/);
  assert.match(description, /title: "Trop de tentatives"/);
  assert.match(description, /too many attempts/);
});

test('a captcha and a maintenance page are told apart', () => {
  const response = new Response('', { status: 200, headers: { 'content-type': 'text/html' } });
  assert.match(describeLoginPage(response, '<html>recaptcha here</html>'), /captcha/);
  assert.match(describeLoginPage(response, '<html>site en maintenance</html>'), /maintenance/);
});

test('describeLoginPage survives a response it knows nothing about', () => {
  assert.match(describeLoginPage(undefined, undefined), /HTTP \?/);
  assert.match(describeLoginPage(null, ''), /0 bytes/);
});

test('the missing-token error carries the diagnosis and is not retried', async (t) => {
  const calls = stubFetch(t, {
    ...loginRoutes(),
    // GRDF serves something that is not its login form.
    'https://monespace.grdf.fr/': () =>
      htmlResponse('<html><head><title>Service indisponible</title></head></html>'),
  });

  await assert.rejects(createClient().login(), (err) => {
    assert.ok(err instanceof GrdfAuthError);
    assert.match(err.message, /No login token/);
    assert.match(err.message, /Service indisponible/);
    return true;
  });
  // Not retried: hammering a login that serves no form helps nobody.
  assert.equal(calls.filter((call) => call.url === 'https://monespace.grdf.fr/').length, 1);
});

/** What undici throws when the connection never reaches the server. */
function networkError(code) {
  const err = new TypeError('fetch failed');
  err.cause = Object.assign(new Error(code), { code });
  return err;
}

test('a refused or unreachable GRDF is named, not left as "fetch failed"', () => {
  const url = 'https://monespace.grdf.fr/api/e-conso/pce';
  const refused = describeNetworkFailure(networkError('ECONNREFUSED'), url);
  assert.ok(refused instanceof GrdfNetworkError);
  assert.match(refused.message, /monespace\.grdf\.fr refused the connection/);
  assert.match(refused.message, /ECONNREFUSED/);
  assert.match(refused.message, /not a refused login/);

  assert.match(
    describeNetworkFailure(networkError('UND_ERR_CONNECT_TIMEOUT'), url).message,
    /did not accept the connection in time/,
  );
  assert.match(describeNetworkFailure(networkError('ENOTFOUND'), url).message, /DNS/);
  assert.match(
    describeNetworkFailure(networkError('ENETUNREACH'), url).message,
    /network is unreachable/,
  );
});

test('an unrecognized transport failure is still reported as one, and retryable', () => {
  const err = describeNetworkFailure(new TypeError('fetch failed'), 'https://monespace.grdf.fr/');
  assert.ok(err instanceof GrdfNetworkError);
  assert.equal(err.retryable, true);
  assert.match(err.message, /failed before any answer/);
});

test('an error that is not a transport failure is left alone', () => {
  assert.equal(describeNetworkFailure(new Error('boom'), 'https://monespace.grdf.fr/'), undefined);
  assert.equal(describeNetworkFailure(undefined, 'https://monespace.grdf.fr/'), undefined);
});

test('an API call rides out a connection blip instead of losing the pass', async (t) => {
  let calls = 0;
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const routes = loginRoutes();
  globalThis.fetch = async (url, options = {}) => {
    if (url.startsWith('https://monespace.grdf.fr/api/e-conso')) {
      calls += 1;
      if (calls === 1) {
        throw networkError('ECONNREFUSED');
      }
      return jsonResponse([{ pce: '012' }]);
    }
    const [, handler] = Object.entries(routes).find(([pattern]) => url.startsWith(pattern));
    return handler(url, options, 0);
  };

  const pces = await createClient().getPceList();

  assert.deepEqual(pces, [{ pce: '012' }]);
  assert.equal(calls, 2, 'the call was replayed after the blip');
});

test('a GRDF that stays unreachable fails the pass with the reason', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async () => {
    throw networkError('ECONNREFUSED');
  };

  await assert.rejects(createClient({ retryCount: 2, loginRetryCount: 1 }).getPceList(), (err) => {
    assert.ok(err instanceof GrdfNetworkError);
    assert.match(err.message, /refused the connection/);
    return true;
  });
});
