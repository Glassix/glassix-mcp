// Everything that talks to the Glassix token endpoint: the code exchange, the rotating refresh token, the access tokens and sign-out.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { dirname } from 'node:path';
import { UserError } from './config.js';
import { plainText, withoutSecrets } from './format.js';
import { type Family, httpsSend, UNEXPECTED_ANSWER, unreachable } from './http.js';

export type { Family };

export interface Department {
  id: string;
  name: string;
}

export interface Identity {
  userName: string;
  // Empty when Glassix did not give it: an older Glassix does not.
  userId: string;
  departments: Department[];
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
  user_id?: unknown;
  departments: Department[];
  access_token?: unknown;
  expires_in?: unknown;
}

const TOKEN_PATH = '/api/v1.2/mcp/token';
const SIGN_OUT_PATH = '/api/v1.2/mcp/signout';
const CONNECT_TIMEOUT_MS = 5_000;
const MAX_DETAIL_LENGTH = 200;
const MAX_NAME_LENGTH = 100;
// A user name is an email address, and is sent back to Glassix as it is, so it is never cut short of one.
const MAX_USER_NAME_LENGTH = 254;
const MAX_DEPARTMENTS = 200;
const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// An access token is replaced this long before it expires, so a request never leaves with one about to end.
const ACCESS_TOKEN_MARGIN_MS = 5 * 60_000;
// The user's department list comes with every answer of the token endpoint. It is asked for again when it is older than this.
const DEPARTMENTS_MAX_AGE_MS = 10 * 60_000;
// The process that holds the lock file touches it this often, so a file left untouched for LOCK_STALE_MS belongs to a process that died.
const LOCK_BEAT_MS = 5_000;
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 45_000;
const LOCK_RETRY_MS = 100;
// On Windows, creating a file that another process is deleting at that moment fails with one of the last two.
const LOCK_TAKEN = new Set(['EEXIST', 'EPERM', 'EBUSY']);

const NOT_SIGNED_IN = 'Not signed in to Glassix. Use sign_in first.';

export class Session {
  private readonly accessTokens = new Map<string, { token: string; goodUntil: number }>();
  // The sign-in the cached access tokens came from. Another process may sign out, or sign in as someone else, at any time.
  private accessTokensOf: string | null = null;
  private known: { signIn: string; userName: string; userId: string; departments: Department[]; at: number } | null = null;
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

  // Glassix refused this access token, so the next request for the department gets a new one.
  forgetAccessToken(departmentId: string, token: string): void {
    if (this.accessTokens.get(departmentId)?.token === token) {
      this.accessTokens.delete(departmentId);
    }
  }

  // The kind of network address the sign-in was made over. Requests to the API leave over the same one, so Glassix sees every request of a sign-in come from one address.
  async family(): Promise<Family | undefined> {
    return (await this.readSaved())?.family;
  }

  // Tells one saved sign-in from another, and holds nothing of the token itself. Null when nothing is saved.
  async signInId(): Promise<string | null> {
    const saved = await this.readSaved();

    return saved ? createHash('sha256').update(signInOf(saved.refreshToken)).digest('base64url') : null;
  }

  // The departments the signed-in user can work in.
  async departments(): Promise<Department[]> {
    return await this.knownDepartments() ?? this.oneAtATime(async () => {
      const known = await this.knownDepartments();
      if (known) {
        return known;
      }

      const saved = await this.readSaved();
      if (!saved) {
        throw new UserError(NOT_SIGNED_IN, 'not_signed_in');
      }

      return identityOf(await this.refresh(saved)).departments;
    });
  }

  // Ends the sign-in at Glassix and removes it from the keychain. The keychain entry goes even when Glassix cannot be reached: a token nobody holds cannot be used.
  signOut(): Promise<'signed out' | 'not signed in' | 'removed here only'> {
    return this.oneAtATime(async () => {
      this.accessTokens.clear();
      this.known = null;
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

  // The signed-in user's user name. It comes with the departments.
  async userName(): Promise<string> {
    await this.departments();

    return this.known?.userName ?? '';
  }

  // The signed-in user's id, or nothing when Glassix did not give one. It comes with the departments too.
  async userId(): Promise<string> {
    await this.departments();

    return this.known?.userId ?? '';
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

  private async knownDepartments(): Promise<Department[] | null> {
    if (!this.known || this.now() - this.known.at >= DEPARTMENTS_MAX_AGE_MS) {
      return null;
    }

    const saved = await this.readSaved();

    return saved && signInOf(saved.refreshToken) === this.known.signIn ? this.known.departments : null;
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

    const signIn = signInOf(refreshToken);
    const identity = identityOf(answer);
    // The user of a sign-in does not change. An answer that leaves the id out does not take away the one an earlier answer gave.
    this.known = { signIn, ...identity, userId: identity.userId || (this.known?.signIn === signIn ? this.known.userId : ''), at: this.now() };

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
  const detail = typeof description === 'string' && description ? ` Glassix said: ${plainText(withoutSecrets(description), MAX_DETAIL_LENGTH)}` : '';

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

export function httpsPost(host: string): Post {
  const send = httpsSend(host);

  return (path, body, family) => send({ method: 'POST', path, body, family });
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

// The part of a refresh token that stays the same through its rotations: everything before the secret.
const signInOf = (refreshToken: string): string => refreshToken.slice(0, Math.max(0, refreshToken.lastIndexOf('.'))) || refreshToken;

function identityOf(answer: TokenAnswer): Identity {
  return {
    userName: plainText(answer.user_name, MAX_USER_NAME_LENGTH),
    // Anything that is not an id is dropped: the id is shown to the model and sent back to Glassix.
    userId: typeof answer.user_id === 'string' && USER_ID.test(answer.user_id) ? answer.user_id.toLowerCase() : '',
    departments: answer.departments.slice(0, MAX_DEPARTMENTS).map(({ id, name }) => ({ id: plainText(id, MAX_NAME_LENGTH), name: plainText(name, MAX_NAME_LENGTH) })),
    expiresInSeconds: answer.refresh_token_expires_in,
  };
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
