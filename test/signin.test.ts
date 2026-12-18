import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { UserError } from '../src/config.js';
import { type CallbackResult, challengeOf, confirmationCode, listenForCallback, newLinkSecrets, newSecret, SignIn } from '../src/signin.js';

// The worked example of RFC 7636, appendix B, and the confirmation codes the Glassix platform's own tests expect for it.
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const CODE = 'c'.repeat(43);
const STATE = 'state-of-this-test';

test('the challenge is the base64url SHA-256 of the verifier', () => {
  assert.equal(challengeOf(VERIFIER), CHALLENGE);
});

test('the confirmation code is six digits from the first four bytes of the challenge', () => {
  // E9Me... decodes to 13 D3 1E 96 ...: 0x13D31E96 = 332603030, and 332603030 mod 1000000 = 603030.
  assert.equal(confirmationCode(CHALLENGE), '603-030');
  assert.equal(confirmationCode(Buffer.from([0, 0, 0, 7, ...new Array<number>(28).fill(0)]).toString('base64url')), '000-007');
  assert.equal(confirmationCode(Buffer.from([0xff, 0xff, 0xff, 0xff, ...new Array<number>(28).fill(0)]).toString('base64url')), '967-295');
  assert.throws(() => confirmationCode('too-short'));
});

test('a new secret is 43 unreserved characters and differs each time', () => {
  const secret = newSecret();

  assert.match(secret, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(newSecret(), secret);
});

test('the values of the sign-in link never hold a double hyphen', () => {
  // The challenge of this verifier is Q7qtzvBRiZlL--r1sUpPIZAIk4QZzxc1_cpWve_qJKM.
  const draws = ['verifier-number-164xxxxxxxxxxxxxxxxxxxxxxxx', VERIFIER, 'state--with-a-double-hyphen', 'state-with-single-hyphens'];

  const secrets = newLinkSecrets(() => draws.shift()!);

  assert.deepEqual(secrets, { verifier: VERIFIER, challenge: CHALLENGE, state: 'state-with-single-hyphens' });
  assert.equal(draws.length, 0);

  for (let count = 0; count < 2000; count++) {
    const { verifier, challenge, state } = newLinkSecrets();
    assert.equal(challenge, challengeOf(verifier));
    assert.ok(!challenge.includes('--') && !state.includes('--'));
  }
});

function get(url: string, headers: Record<string, string> = {}, method = 'GET'): Promise<{ status: number; text: string; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const call = request(url, { method, headers }, (response) => {
      let text = '';
      response.on('data', (chunk) => (text += chunk));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, text, headers: response.headers }));
    });
    call.on('error', reject);
    call.end();
  });
}

async function listen(isSignedIn = true, timeoutMs = 5_000) {
  const results: CallbackResult[] = [];
  const listener = await listenForCallback(STATE, timeoutMs, async (result) => {
    results.push(result);
    return isSignedIn;
  });

  return { ...listener, results };
}

test('the listener takes the code from the one callback with the right state, then closes', async () => {
  const { redirectUri, results } = await listen();
  assert.match(redirectUri, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/callback$/);

  const page = await get(`${redirectUri}?code=${CODE}&state=${STATE}`);

  assert.equal(page.status, 200);
  assert.match(page.text, /You are signed in/);
  assert.ok(!page.text.includes(CODE) && !page.text.includes(STATE));
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.equal(page.headers['content-security-policy'], "default-src 'none'; frame-ancestors 'none'");
  assert.deepEqual(results, [{ code: CODE }]);
  await assert.rejects(get(`${redirectUri}?code=${CODE}&state=${STATE}`), 'the listener is closed');
});

test('a request with the wrong state, path, method or host is refused and the listener keeps waiting', async () => {
  const { redirectUri, results } = await listen();
  const origin = redirectUri.replace('/callback', '');

  const refused = [
    await get(`${redirectUri}?code=${CODE}&state=another-state`),
    await get(`${redirectUri}?code=${CODE}`),
    await get(`${origin}/?code=${CODE}&state=${STATE}`),
    await get(`${origin}/callback/more?code=${CODE}&state=${STATE}`),
    await get(`${redirectUri}?code=${CODE}&state=${STATE}`, {}, 'POST'),
    await get(`${redirectUri}?code=${CODE}&state=${STATE}`, { Host: 'attacker.example' }),
    await get(`${redirectUri}?code=${CODE}&state=${STATE}`, { Host: `localhost:${new URL(redirectUri).port}` }),
  ];

  assert.deepEqual(refused.map((page) => page.status), [400, 400, 400, 400, 400, 400, 400]);
  assert.deepEqual(results, []);

  assert.equal((await get(`${redirectUri}?code=${CODE}&state=${STATE}`)).status, 200);
  assert.deepEqual(results, [{ code: CODE }]);
});

test('Cancel on the consent page ends the wait as cancelled', async () => {
  const { redirectUri, results } = await listen(false);

  const page = await get(`${redirectUri}?error=access_denied&state=${STATE}`);

  assert.equal(page.status, 400);
  assert.match(page.text, /cancelled/);
  assert.deepEqual(results, [{ error: 'cancelled' }]);
});

test('a callback with the right state but no usable code fails the sign-in', async () => {
  const { redirectUri, results } = await listen(false);

  const page = await get(`${redirectUri}?code=not-a-code&state=${STATE}`);

  assert.match(page.text, /did not work/);
  assert.deepEqual(results, [{ error: 'failed' }]);
});

test('a failed code exchange shows the failure in the browser', async () => {
  const { redirectUri } = await listen(false);

  const page = await get(`${redirectUri}?code=${CODE}&state=${STATE}`);

  assert.equal(page.status, 400);
  assert.match(page.text, /did not work/);
});

test('the listener times out when no callback arrives', async () => {
  const { redirectUri, results } = await listen(true, 50);

  await new Promise((resolve) => setTimeout(resolve, 150));

  assert.deepEqual(results, [{ error: 'timeout' }]);
  await assert.rejects(get(`${redirectUri}?code=${CODE}&state=${STATE}`));
});

interface Exchange {
  code: string;
  verifier: string;
  redirectUri: string;
  family: number;
}

function signInWith(options: { baseDomain?: string; refuse?: UserError; approve?: 'allow' | 'cancel' | 'never'; timeoutMs?: number } = {}) {
  const exchanges: Exchange[] = [];
  const opened: URL[] = [];
  let browser: Promise<unknown> = Promise.resolve();
  const host = `acme.${options.baseDomain ?? 'glassix.com'}`;
  const session = {
    exchange: async (code: string, verifier: string, redirectUri: string, family: 4 | 6) => {
      exchanges.push({ code, verifier, redirectUri, family });
      if (options.refuse) {
        throw options.refuse;
      }

      return { userName: 'dana@acme.example', userId: '', departments: [], expiresInSeconds: 600 };
    },
  };
  // Stands in for the browser and the consent page: it comes back to the callback address the way the platform does.
  const openInBrowser = (address: string) => {
    const url = new URL(address);
    opened.push(url);
    const back = `${url.searchParams.get('redirect_uri')}?${options.approve === 'cancel' ? 'error=access_denied' : `code=${CODE}`}&state=${url.searchParams.get('state')}`;
    browser = options.approve === 'never' ? Promise.resolve() : get(back);
  };
  const signIn = new SignIn({ workspace: 'acme', host, isDefaultDomain: !options.baseDomain }, session, async () => 6, openInBrowser, options.timeoutMs ?? 5_000);

  return { signIn, exchanges, opened, done: () => browser };
}

test('sign-in opens the consent page with an S256 challenge and exchanges the code with the matching verifier', async () => {
  const { signIn, exchanges, opened, done } = signInWith();

  const message = await signIn.start();
  await done();

  const url = opened[0]!;
  assert.equal(`${url.origin}${url.pathname}`, 'https://acme.glassix.com/oauth/authorize');
  assert.deepEqual([...url.searchParams.keys()].sort(), ['code_challenge', 'code_challenge_method', 'redirect_uri', 'response_type', 'state']);
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.match(url.searchParams.get('state')!, /^[A-Za-z0-9_-]{43}$/);

  const challenge = url.searchParams.get('code_challenge')!;
  assert.ok(message.includes(`Confirmation code: ${confirmationCode(challenge)}`));
  assert.ok(message.includes(url.href));
  assert.ok(!message.includes('not at glassix.com'));

  assert.equal(exchanges.length, 1);
  assert.equal(exchanges[0]!.code, CODE);
  assert.equal(challengeOf(exchanges[0]!.verifier), challenge);
  assert.equal(exchanges[0]!.redirectUri, url.searchParams.get('redirect_uri'));
  assert.equal(exchanges[0]!.family, 6);
  assert.ok(!message.includes(exchanges[0]!.verifier));
  assert.equal(signIn.waitingMessage, null);
  assert.equal(signIn.lastFailure, null);
});

test('with a base domain override the sign-in message names the host', async () => {
  const { signIn, opened, done } = signInWith({ baseDomain: 'staging.example.org' });

  const message = await signIn.start();
  await done();

  assert.equal(opened[0]!.host, 'acme.staging.example.org');
  assert.ok(message.includes('this sign-in is at acme.staging.example.org, not at glassix.com'));
});

test('a second sign-in while one is waiting repeats the same message and opens nothing', async () => {
  const { signIn, opened } = signInWith({ approve: 'never' });

  const first = await signIn.start();
  const second = await signIn.start();

  assert.equal(second, first);
  assert.equal(opened.length, 1);
  assert.equal(signIn.waitingMessage, first);

  await signIn.cancel();
  assert.equal(signIn.waitingMessage, null);
});

test('a cancelled, refused or timed-out sign-in is remembered as the last failure', async () => {
  const cancelled = signInWith({ approve: 'cancel' });
  await cancelled.signIn.start();
  await cancelled.done();
  assert.match(cancelled.signIn.lastFailure!, /cancelled/);
  assert.equal(cancelled.exchanges.length, 0);

  const refused = signInWith({ refuse: new UserError('The connector is turned off.') });
  await refused.signIn.start();
  await refused.done();
  assert.equal(refused.signIn.lastFailure, 'The connector is turned off.');
  assert.equal(refused.signIn.waitingMessage, null);

  const timedOut = signInWith({ approve: 'never', timeoutMs: 50 });
  await timedOut.signIn.start();
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.match(timedOut.signIn.lastFailure!, /in time/);
  assert.equal(timedOut.signIn.waitingMessage, null);
});

test('two sign-in calls at the same moment share one attempt: one browser window, one code', async () => {
  const { signIn, opened } = signInWith({ approve: 'never' });

  const [first, second] = await Promise.all([signIn.start(), signIn.start()]);

  assert.equal(second, first);
  assert.equal(opened.length, 1);
  await signIn.cancel();
});

test('after a cancel the listener is closed, so a late Allow in the browser signs nobody in', async () => {
  const { signIn, opened, exchanges } = signInWith({ approve: 'never' });
  await signIn.start();
  const url = opened[0]!;

  await signIn.cancel();

  await assert.rejects(get(`${url.searchParams.get('redirect_uri')}?code=${CODE}&state=${url.searchParams.get('state')}`));
  assert.equal(exchanges.length, 0);
});

test('a second callback while the first is still being handled is refused', async () => {
  const results: CallbackResult[] = [];
  let release = () => {};
  const { redirectUri } = await listenForCallback(STATE, 5_000, async (result) => {
    results.push(result);
    await new Promise<void>((resolve) => (release = resolve));
    return true;
  });

  const first = get(`${redirectUri}?code=${CODE}&state=${STATE}`);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const second = await get(`${redirectUri}?code=${'d'.repeat(43)}&state=${STATE}`);
  release();

  assert.equal(second.status, 400);
  assert.equal((await first).status, 200);
  assert.deepEqual(results, [{ code: CODE }]);
});
