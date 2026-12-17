// Everything that talks to the Glassix token endpoint: the code exchange, the rotating refresh token, the access tokens and sign-out.
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { connect } from 'node:net';
import { dirname } from 'node:path';
import { UserError } from './config.js';

export type Family = 4 | 6;

export interface Identity {
  userName: string;
  departments: { id: string; name: string }[];
  expiresInSeconds: number;
}

// Sends a JSON body to a path on the workspace's host over one address family, and returns the status with the parsed JSON answer (null when it is not JSON).
export type Post = (path: string, body: Record<string, string>, family: Family) => Promise<{ status: number; body: unknown }>;

// The one keychain entry of this workspace. It holds the refresh token and the address family the sign-in was made over.
export interface Store {
  get(): Promise<string | null>;
  set(value: string): Promise<void>;
  delete(): Promise<void>;
}

interface Saved {
  refreshToken: string;
  family: Family;
}

interface TokenAnswer {
  refresh_token: string;
  refresh_token_expires_in: number;
  user_name: string;
  departments: { id: string; name: string }[];
  access_token?: unknown;
  expires_in?: unknown;
}

const TOKEN_PATH = '/api/v1.2/mcp/token';
const SIGN_OUT_PATH = '/api/v1.2/mcp/signout';
// The whole request, from connecting to the last byte of the answer.
const REQUEST_TIMEOUT_MS = 15_000;
const CONNECT_TIMEOUT_MS = 5_000;
const MAX_ANSWER_BYTES = 64 * 1024;
const MAX_DETAIL_LENGTH = 200;
const MAX_NAME_LENGTH = 100;
const MAX_DEPARTMENTS = 200;
// An access token is replaced this long before it expires, so a request never leaves with one about to end.
const ACCESS_TOKEN_MARGIN_MS = 5 * 60_000;
// The process that holds the lock file touches it this often, so a file left untouched for LOCK_STALE_MS belongs to a process that died.
const LOCK_BEAT_MS = 5_000;
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 45_000;
const LOCK_RETRY_MS = 100;
// On Windows, creating a file that another process is deleting at that moment fails with one of the last two.
const LOCK_TAKEN = new Set(['EEXIST', 'EPERM', 'EBUSY']);

const NOT_SIGNED_IN = 'Not signed in to Glassix. Use the sign in tool first.';
const UNEXPECTED_ANSWER = 'Glassix sent an answer the connector does not understand. Try again, or update the connector.';

export class Session {
  private readonly accessTokens = new Map<string, { token: string; goodUntil: number }>();
  // The sign-in the cached access tokens came from. Another process may sign out, or sign in as someone else, at any time.
  private accessTokensOf: string | null = null;
  private last: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly post: Post,
    private readonly store: Store,
    private readonly lockFile: string,
    private readonly now: () => number = Date.now,
  ) {}

  // Trades the consent page's one-time code for a sign-in and saves it.
  exchange(code: string, codeVerifier: string, redirectUri: string, family: Family): Promise<Identity> {
    return this.oneAtATime(async () => {
      const answer = await this.callTokenEndpoint({ grant_type: 'authorization_code', code, code_verifier: codeVerifier, redirect_uri: redirectUri }, family);
      this.accessTokens.clear();

      return identityOf(answer);
    });
  }

  // Null when no sign-in is saved on this computer.
  whoAmI(): Promise<Identity | null> {
    return this.oneAtATime(async () => {
      const saved = await this.readSaved();

      return saved ? identityOf(await this.refresh(saved)) : null;
    });
  }

  // A public API token for one department, kept in memory until shortly before it expires, or until the saved sign-in is no longer the one it came from.
  async accessToken(departmentId: string): Promise<string> {
    return await this.cachedAccessToken(departmentId) ?? this.oneAtATime(async () => {
      const cached = await this.cachedAccessToken(departmentId);
      if (cached) {
        return cached;
      }

      const saved = await this.readSaved();
      if (!saved) {
        throw new UserError(NOT_SIGNED_IN, 'not_signed_in');
      }

      const answer = await this.refresh(saved, departmentId);
      if (typeof answer.access_token !== 'string' || !answer.access_token || typeof answer.expires_in !== 'number') {
        throw new UserError(UNEXPECTED_ANSWER);
      }

      this.accessTokensOf = signInOf(answer.refresh_token);
      this.accessTokens.set(departmentId, { token: answer.access_token, goodUntil: this.now() + answer.expires_in * 1000 - ACCESS_TOKEN_MARGIN_MS });

      return answer.access_token;
    });
  }

  // Ends the sign-in at Glassix and removes it from the keychain. The keychain entry goes even when Glassix cannot be reached: a token nobody holds cannot be used.
  signOut(): Promise<'signed out' | 'not signed in' | 'removed here only'> {
    return this.oneAtATime(async () => {
      this.accessTokens.clear();
      const saved = await this.readSaved();
      if (!saved) {
        await this.store.delete();
        return 'not signed in';
      }

      const isEndedAtGlassix = await this.post(SIGN_OUT_PATH, { refresh_token: saved.refreshToken }, saved.family).then(
        ({ status, body }) => status === 200 || errorOf(status, body).code === 'invalid_grant',
        () => false,
      );
      await this.store.delete();

      return isEndedAtGlassix ? 'signed out' : 'removed here only';
    });
  }

  // The refresh token changes on every use, and two uses at once (or one use of an old token) end the sign-in at Glassix.
  // So every call that sends it runs alone: after the previous one in this process, and under a lock file shared with other processes of this server on the computer.
  // The token is read from the keychain inside the lock and never kept in memory between calls, so each process always sends the newest one.
  private oneAtATime<T>(work: () => Promise<T>): Promise<T> {
    const run = this.last.then(() => withFileLock(this.lockFile, work));
    this.last = run.catch(() => undefined);

    return run;
  }

  private async cachedAccessToken(departmentId: string): Promise<string | null> {
    if (this.accessTokens.size === 0) {
      return null;
    }

    const saved = await this.readSaved();
    if (!saved || signInOf(saved.refreshToken) !== this.accessTokensOf) {
      this.accessTokens.clear();
      return null;
    }

    const cached = this.accessTokens.get(departmentId);

    return cached && cached.goodUntil > this.now() ? cached.token : null;
  }

  private async refresh(saved: Saved, departmentId?: string): Promise<TokenAnswer> {
    try {
      const body = { grant_type: 'refresh_token', refresh_token: saved.refreshToken, ...(departmentId ? { department_id: departmentId } : {}) };

      return await this.callTokenEndpoint(body, saved.family);
    } catch (error) {
      // Any other refusal did not rotate the token: the saved one is still the current one.
      if (error instanceof UserError && error.code === 'invalid_grant') {
        this.accessTokens.clear();
        await this.store.delete();
      }

      throw error;
    }
  }

  // Every 200 carries the next refresh token and ends the one that was sent, so it is saved before anything else is done with the answer, even checking the rest of it.
  private async callTokenEndpoint(body: Record<string, string>, family: Family): Promise<TokenAnswer> {
    const { status, body: answer } = await this.post(TOKEN_PATH, body, family);
    if (status !== 200) {
      throw errorOf(status, answer);
    }

    const refreshToken = (answer as Partial<TokenAnswer> | null)?.refresh_token;
    if (typeof refreshToken !== 'string' || !refreshToken) {
      throw new UserError(UNEXPECTED_ANSWER);
    }

    await this.store.set(JSON.stringify({ refreshToken, family } satisfies Saved));
    if (!isTokenAnswer(answer)) {
      throw new UserError(UNEXPECTED_ANSWER);
    }

    return answer;
  }

  private async readSaved(): Promise<Saved | null> {
    const text = await this.store.get();
    if (!text) {
      return null;
    }

    try {
      const saved = JSON.parse(text) as Partial<Saved> | null;
      if (saved && typeof saved.refreshToken === 'string' && (saved.family === 4 || saved.family === 6)) {
        return { refreshToken: saved.refreshToken, family: saved.family };
      }
    } catch {
      // An entry that cannot be read is treated as no sign-in.
    }

    return null;
  }
}

// Turns a refusal of the token endpoint, { error, error_description }, into a message the user can act on.
export function errorOf(status: number, body: unknown): UserError {
  const { error, error_description: description } = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const detail = typeof description === 'string' && description ? ` Glassix said: ${plainText(description, MAX_DETAIL_LENGTH)}` : '';

  switch (error) {
    case 'invalid_grant':
      return new UserError('The Glassix sign-in has ended or is no longer valid. Sign in again.', 'invalid_grant');
    case 'invalid_request':
      return new UserError(`Glassix did not accept the request. Check the workspace name in the connector's settings.${detail}`, 'invalid_request');
    case 'access_denied':
      return new UserError(`Glassix refused access for this user.${detail}`, 'access_denied');
    case 'connector_disabled':
      return new UserError('The Glassix MCP connector is turned off for this workspace. A workspace admin can turn it on in the Security settings.', 'connector_disabled');
    case 'api_tier_blocked':
      return new UserError('This workspace has no access to the Glassix public API, so the connector cannot be used with it.', 'api_tier_blocked');
    case 'slow_down':
      return new UserError('Too many requests to the Glassix sign-in. Wait a minute and try again.', 'slow_down');
    case 'temporarily_unavailable':
      return new UserError('Glassix could not check the sign-in right now. Try again in a moment.', 'temporarily_unavailable');
    default:
      return new UserError(`Glassix answered with an unexpected error (HTTP ${status}). Try again later.`, 'unexpected');
  }
}

// Posts over https to one host only. It never follows a redirect, so a refresh token cannot be sent anywhere but the host it came from.
export function httpsPost(host: string): Post {
  return (path, body, family) =>
    new Promise((resolve, reject) => {
      const text = JSON.stringify(body);
      const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), Accept: 'application/json', 'User-Agent': 'glassix-mcp' };
      // The certificate is always checked, whatever the environment says.
      const call = request({ host, path, method: 'POST', family, agent: false, rejectUnauthorized: true, headers }, (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_ANSWER_BYTES) {
            reject(new UserError(UNEXPECTED_ANSWER));
            call.destroy();
          } else {
            chunks.push(chunk);
          }
        });
        response.on('end', () => {
          let parsed: unknown = null;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            // Not JSON: the status alone decides.
          }

          resolve({ status: response.statusCode ?? 0, body: parsed });
        });
      });

      const deadline = setTimeout(() => call.destroy(Object.assign(new Error('Timed out.'), { code: 'ETIMEDOUT' })), REQUEST_TIMEOUT_MS);
      // A connection that closes before the answer is complete ends the call too. After a complete answer this changes nothing.
      call.on('close', () => {
        clearTimeout(deadline);
        reject(unreachable(host, 'ECONNRESET'));
      });
      // The message names only the host and the error code: never the request, which carries the token.
      call.on('error', (error: NodeJS.ErrnoException) => reject(unreachable(host, error.code)));
      call.end(text);
    });
}

// A sign-in is bound to the caller's IP address, and a computer with IPv4 and IPv6 can reach Glassix over either.
// One family is picked at sign-in, IPv4 when it connects, and saved with the sign-in so every later call leaves over the same one.
export async function pickFamily(host: string): Promise<Family> {
  for (const family of [4, 6] as const) {
    if (await connects(host, family)) {
      return family;
    }
  }

  throw unreachable(host);
}

function unreachable(host: string, code?: string): UserError {
  return new UserError(`Could not reach ${host}${code ? ` (${code})` : ''}. Check the internet connection and the workspace name.`, 'unreachable');
}

function connects(host: string, family: Family): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port: 443, family, timeout: CONNECT_TIMEOUT_MS });
    const finish = (isConnected: boolean) => {
      socket.destroy();
      resolve(isConnected);
    };
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

// Names come from the workspace and end up in text the model reads: they are kept to one plain, short line each.
// The part of a refresh token that stays the same through its rotations: everything before the secret.
const signInOf = (refreshToken: string): string => refreshToken.slice(0, Math.max(0, refreshToken.lastIndexOf('.'))) || refreshToken;

function identityOf(answer: TokenAnswer): Identity {
  return {
    userName: plainText(answer.user_name, MAX_NAME_LENGTH),
    departments: answer.departments.slice(0, MAX_DEPARTMENTS).map(({ id, name }) => ({ id, name: plainText(name, MAX_NAME_LENGTH) })),
    expiresInSeconds: answer.refresh_token_expires_in,
  };
}

// Drops control, direction and invisible characters, and line breaks, and cuts the text to a length.
function plainText(text: string, maxLength: number): string {
  return text.replace(/\p{Cf}/gu, '').replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ').trim().slice(0, maxLength);
}

function isTokenAnswer(value: unknown): value is TokenAnswer {
  const answer = value as Partial<TokenAnswer> | null;

  return typeof answer === 'object' && answer !== null
    && typeof answer.refresh_token === 'string' && answer.refresh_token.length > 0
    && typeof answer.refresh_token_expires_in === 'number'
    && typeof answer.user_name === 'string'
    && Array.isArray(answer.departments)
    && answer.departments.every((department) => typeof department?.id === 'string' && typeof department.name === 'string');
}

// Runs the work while holding a lock file that every process of this server on the computer shares.
// The file holds a random id of its holder, so a process only ever removes its own lock or one whose holder died.
async function withFileLock<T>(file: string, work: () => Promise<T>): Promise<T> {
  const owner = randomUUID();
  const holder = (path = file) => readFile(path, 'utf8').catch(() => null);
  const giveUpAt = Date.now() + LOCK_WAIT_MS;
  const cannotLock = new UserError('The connector could not create its lock file in your home folder.');
  await mkdir(dirname(file), { recursive: true, mode: 0o700 }).catch(() => Promise.reject(cannotLock));

  for (;;) {
    try {
      await writeFile(file, owner, { flag: 'wx', mode: 0o600 });
      break;
    } catch (error) {
      if (!LOCK_TAKEN.has((error as NodeJS.ErrnoException).code ?? '')) {
        throw cannotLock;
      }
    }

    // A holder that died leaves a file nobody touches. It is moved aside, which only one waiting process can do, and put back if it turns out to be a newer lock than the one that was seen.
    const seen = await holder();
    const age = await stat(file).then((stats) => Date.now() - stats.mtimeMs, () => 0);
    const aside = `${file}.${owner}`;
    if (age > LOCK_STALE_MS && await rename(file, aside).then(() => true, () => false)) {
      if (await holder(aside) !== seen) {
        await rename(aside, file).catch(() => undefined);
      }

      await remove(aside);
    } else if (Date.now() > giveUpAt) {
      throw new UserError('Another Glassix request is still running on this computer. Try again in a moment.');
    } else {
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
    }
  }

  const beat = setInterval(() => {
    const now = new Date();
    void utimes(file, now, now).catch(() => undefined);
  }, LOCK_BEAT_MS);
  beat.unref();

  try {
    return await work();
  } finally {
    clearInterval(beat);
    if (await holder() === owner) {
      await remove(file);
    }
  }
}

// Deleting can fail for a moment on Windows while another process looks at the file. A file that stays is taken over as a dead holder's.
async function remove(file: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const isGone = await unlink(file).then(() => true, (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
    if (isGone) {
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
  }
}
