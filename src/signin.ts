// The browser sign-in: OAuth authorization code with PKCE (S256), approved on the Glassix consent page and returned to a listener on this computer.
import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { type Config, UserError } from './config.js';
import type { Family, Session } from './tokens.js';

export type CallbackResult = { code: string } | { error: 'cancelled' | 'failed' | 'timeout' };

const CALLBACK_PATH = '/callback';
const ONE_TIME_CODE = /^[A-Za-z0-9_-]{43}$/;
const SIGN_IN_TIMEOUT_MS = 10 * 60_000;

const PAGES = {
  signedIn: 'You are signed in to Glassix. You can close this tab and go back to your AI assistant.',
  cancelled: 'The sign-in was cancelled. You can close this tab.',
  failed: 'The sign-in did not work. Go back to your AI assistant and start the sign-in again.',
  notValid: 'This is not a valid Glassix sign-in link.',
};

// 32 random bytes as 43 base64url characters: the form of the PKCE verifier and of the state.
export const newSecret = (): string => randomBytes(32).toString('base64url');

export const challengeOf = (verifier: string): string => createHash('sha256').update(verifier, 'ascii').digest('base64url');

// The random values of one sign-in. The challenge and the state travel in the sign-in link, and a web firewall in front
// of a site can read "--" in a link as the start of a SQL comment and block the page. So each is drawn again until it
// has none; about one draw in a hundred repeats.
export function newLinkSecrets(draw: () => string = newSecret): { verifier: string; challenge: string; state: string } {
  const drawUntil = (isFit: (value: string) => boolean): string => {
    let value = draw();
    while (!isFit(value)) {
      value = draw();
    }
    return value;
  };

  const verifier = drawUntil((value) => !challengeOf(value).includes('--'));
  const state = drawUntil((value) => !value.includes('--'));
  return { verifier, challenge: challengeOf(verifier), state };
}

// The six digits the consent page shows too: the first four bytes of the challenge's hash as a big-endian number, modulo 1,000,000.
export function confirmationCode(challenge: string): string {
  const hash = Buffer.from(challenge, 'base64url');
  if (hash.length !== 32) {
    throw new Error('Not an S256 code challenge.');
  }

  const digits = String(hash.readUInt32BE(0) % 1_000_000).padStart(6, '0');

  return `${digits.slice(0, 3)}-${digits.slice(3)}`;
}

// Listens on 127.0.0.1, on a free port, for the one redirect the consent page sends back.
// `finish` runs once: with the code, a refusal, or a timeout. For a code it answers whether the sign-in then succeeded, so the browser page can say so.
// A request with the wrong state, path or host is refused and does not end the wait.
export async function listenForCallback(
  state: string,
  timeoutMs: number,
  finish: (result: CallbackResult) => Promise<boolean>,
): Promise<{ redirectUri: string; close: () => void }> {
  let isDone = false;
  let port = 0;
  let timer: NodeJS.Timeout | undefined;

  const server = createServer((request, response) => {
    let url: URL | null = null;
    try {
      url = new URL(request.url ?? '', 'http://127.0.0.1');
    } catch {
      // Refused below.
    }

    const isCallback = url !== null
      && request.method === 'GET'
      && url.pathname === CALLBACK_PATH
      && request.headers.host === `127.0.0.1:${port}`
      && isSameText(url.searchParams.get('state'), state);
    if (isDone || url === null || !isCallback) {
      respond(response, 400, PAGES.notValid);
      return;
    }

    isDone = true;
    clearTimeout(timer);
    const code = url.searchParams.get('code');
    const result: CallbackResult = code !== null && ONE_TIME_CODE.test(code)
      ? { code }
      : { error: url.searchParams.get('error') === 'access_denied' ? 'cancelled' : 'failed' };

    void finish(result)
      .catch(() => false)
      .then((isSignedIn) => {
        const page = isSignedIn ? PAGES.signedIn : 'error' in result && result.error === 'cancelled' ? PAGES.cancelled : PAGES.failed;
        respond(response, isSignedIn ? 200 : 400, page);
        close();
      });
  });

  const close = () => {
    server.close();
    server.closeAllConnections();
  };

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  port = (server.address() as AddressInfo).port;

  timer = setTimeout(() => {
    if (!isDone) {
      isDone = true;
      close();
      void finish({ error: 'timeout' }).catch(() => false);
    }
  }, timeoutMs);

  // Neither the listener nor its timer keeps the process alive after the MCP client has gone.
  server.unref();
  timer.unref();

  return {
    redirectUri: `http://127.0.0.1:${port}${CALLBACK_PATH}`,
    close: () => {
      isDone = true;
      clearTimeout(timer);
      close();
    },
  };
}

export class SignIn {
  // Why the last attempt ended without a sign-in, for the next "who am I".
  lastFailure: string | null = null;
  private waiting: { message: string; close: () => void } | null = null;
  private starting: Promise<string> | null = null;

  constructor(
    private readonly config: Config,
    private readonly session: Pick<Session, 'exchange'>,
    private readonly pickFamily: (host: string) => Promise<Family>,
    private readonly openInBrowser: (url: string) => void = openBrowser,
    private readonly timeoutMs = SIGN_IN_TIMEOUT_MS,
  ) {}

  get waitingMessage(): string | null {
    return this.waiting?.message ?? null;
  }

  // Stops waiting for the browser, for a sign-out while a sign-in is open.
  async cancel(): Promise<void> {
    await this.starting?.catch(() => undefined);
    this.waiting?.close();
    this.waiting = null;
  }

  // Opens the consent page and returns at once with what the user has to do. The sign-in completes when the browser comes back to the listener.
  // Two calls at the same moment share one attempt, so there is only ever one browser window and one confirmation code.
  start(): Promise<string> {
    this.starting ??= this.open().finally(() => {
      this.starting = null;
    });

    return this.starting;
  }

  private async open(): Promise<string> {
    if (this.waiting) {
      return this.waiting.message;
    }

    const { workspace, host, isDefaultDomain } = this.config;
    const family = await this.pickFamily(host);
    const { verifier, challenge, state } = newLinkSecrets();

    const attempt = { message: '', close: () => undefined as void };
    const listener = await listenForCallback(state, this.timeoutMs, async (result) => {
      if (this.waiting === attempt) {
        this.waiting = null;
      }

      if ('error' in result) {
        this.lastFailure = {
          cancelled: 'It was cancelled in the browser.',
          failed: 'The browser came back without a usable answer.',
          timeout: 'Nobody approved it in the browser in time.',
        }[result.error];
        return false;
      }

      try {
        await this.session.exchange(result.code, verifier, listener.redirectUri, family);
        this.lastFailure = null;
        return true;
      } catch (error) {
        this.lastFailure = error instanceof UserError ? error.message : 'An unexpected error.';
        return false;
      }
    });

    const query = new URLSearchParams({
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      redirect_uri: listener.redirectUri,
      state,
    });
    const url = `https://${host}/oauth/authorize?${query}`;

    attempt.message = [
      `A browser window was opened to sign in to the Glassix workspace "${workspace}".`,
      ...(isDefaultDomain ? [] : [`Note: this sign-in is at ${host}, not at glassix.com.`]),
      `Confirmation code: ${confirmationCode(challenge)}`,
      `Press Allow in the browser only if the page shows this same code. The sign-in waits ${Math.round(this.timeoutMs / 60_000)} minutes for the approval.`,
      `If the browser did not open, open this link: ${url}`,
    ].join('\n');
    attempt.close = listener.close;
    this.waiting = attempt;
    this.lastFailure = null;
    this.openInBrowser(url);

    return attempt.message;
  }
}

// Opens the default browser without a shell, so no part of the address is ever read as a command.
function openBrowser(url: string): void {
  // Full paths, so a program of the same name earlier on the PATH is never started instead.
  const [command, args] = process.platform === 'win32'
    ? [join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe'), ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin'
      ? ['/usr/bin/open', [url]]
      : ['/usr/bin/xdg-open', [url]];

  // A failure is ignored: the sign-in message carries the link too.
  spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true })
    .on('error', () => undefined)
    .unref();
}

function isSameText(received: string | null, expected: string): boolean {
  const left = Buffer.from(received ?? '');
  const right = Buffer.from(expected);

  return left.length === right.length && timingSafeEqual(left, right);
}

function respond(response: ServerResponse, status: number, text: string): void {
  response.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    Connection: 'close',
  });
  // The text is one of the fixed pages above: nothing from the request is written back.
  response.end(`<!doctype html><meta charset="utf-8"><title>Glassix MCP connector</title><p>${text}</p>`);
}
