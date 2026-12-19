// The Glassix public API as the signed-in user. Every request serves one department, as the API works, so a question about several departments is one request to each.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { UserError } from './config.js';
import { editDistance, plainText, withoutSecrets } from './format.js';
import { UNEXPECTED_ANSWER } from './http.js';
import type { Method, Send } from './http.js';
import type { Department, Session } from './tokens.js';

// A department with the text that tells it apart: its name, and its id too when another department has the same name.
export interface Place extends Department {
  label: string;
}

export interface ApiRequest {
  method: Method;
  // Below /api/v1.2/, without a leading slash. Built from checked values only.
  path: string;
  query?: Record<string, string>;
  body?: unknown;
  raw?: { contentType: string; bytes: Buffer };
  maxAnswerBytes?: number;
  timeoutMs?: number;
  // The answer is a file: call returns its bytes and kind, as { bytes, contentType }.
  isFile?: boolean;
}

const API = '/api/v1.2';
const API_TIMEOUT_MS = 30_000;
const MAX_API_ANSWER_BYTES = 8 * 1024 * 1024;
// A long conversation with its messages can take more.
export const MAX_CONVERSATION_BYTES = 32 * 1024 * 1024;
// Letters and slashes, and at the end the number of a conversation or the id of a contact. Nothing that could lead a request elsewhere.
const PATH = /^[a-z]+(?:\/[a-z]+)*(?:\/[0-9a-f-]+)?$/i;
// A request that names no department goes to each of the user's departments. Past this many it would be slow and would run into the limits of the sign-in service, so the user names one.
export const MAX_DEPARTMENTS_AT_ONCE = 20;
const MAX_REMEMBERED = 10_000;
const MAX_DETAIL_LENGTH = 300;
// A message that reaches a person cannot be taken back. The app's question to the user is the guard; these bound what a run of approved calls can send.
const MAX_MESSAGES_A_MINUTE = 10;
const MAX_MESSAGES_AN_HOUR = 100;
const SUCCESS = [200, 201, 202, 204];
// Answers that mean Glassix did not do what was asked.
const REFUSED = ['bad_request', 'forbidden', 'not_found', 'rate_limited', 'unauthorized'];

// The signal of the tool call that is running: it says when the client cancelled the call. A call that was cancelled sends nothing more,
// so that a change the user stopped does not reach Glassix a moment later.
export const cancelling = new AsyncLocalStorage<AbortSignal | undefined>();
const stopIfCancelled = (): void => {
  if (cancelling.getStore()?.aborted) {
    throw new UserError('The call was cancelled, so this request was not sent to Glassix.', 'cancelled');
  }
};
// A department by its id, alone or the way the connector prints it after a name that several departments share: "Sales (id)".
const BY_ID = /^(?:(.*\S)\s*\()?\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*\)?$/i;
const SAME_TEXT_MS = 60_000;
// A name as it is compared: without letter case, and with the apostrophes and quote marks that keyboards and phones put in place of the plain ones.
// The departments whose names are close to a name that none has: a slip of the hand, or a part of the name. A sentence that names up to five, or nothing.
function closeNames(asked: string, all: Place[]): string {
  const close = asked.length < 3 ? [] : all
    .map((department) => ({ department, name: folded(department.name) }))
    .filter(({ name }) => name.includes(asked) || (name.length >= 3 && asked.includes(name)) || editDistance(name, asked, 2) <= 2)
    .sort((one, other) => editDistance(one.name, asked, 50) - editDistance(other.name, asked, 50));

  return close.length > 0 ? `Close names: ${close.slice(0, 5).map(({ department }) => department.label).join(', ')}${close.length > 5 ? `, and ${close.length - 5} more` : ''}. ` : '';
}

const folded = (name: string): string => name.toLowerCase().replace(/[\u2018\u2019\u02BC\u05F3\u0060\u00B4]/g, '\'').replace(/[\u201C\u201D\u05F4]/g, '"');

export function labelled(departments: Department[]): Place[] {
  const timesUsed = new Map<string, number>();
  for (const { name } of departments) {
    timesUsed.set(name.toLowerCase(), (timesUsed.get(name.toLowerCase()) ?? 0) + 1);
  }

  return departments.map(({ id, name }) => ({ id, name, label: timesUsed.get(name.toLowerCase()) === 1 ? name : `${name} (${id})` }));
}

export class Glassix {
  // The department each conversation and contact was last seen in, so reading it again needs no search through the departments.
  private readonly homes = new Map<string, string>();
  // Lists that change rarely and have low request limits. A department's entry is only ever read for a user who is in that department.
  private readonly lists = new Map<string, { value: Promise<unknown>; until: number }>();
  // The sign-in that both of them belong to.
  private signIn: string | null = null;
  // When this server sent each message to a person, for the last hour.
  private readonly messages: { at: number; key: string }[] = [];
  private made: { at: number; key: string; is: string }[] = [];

  constructor(
    private readonly send: Send,
    private readonly session: Pick<Session, 'accessToken' | 'departments' | 'family' | 'forgetAccessToken' | 'signInId' | 'userId' | 'userName'>,
    private readonly now: () => number = Date.now,
    // The one folder that files from the computer may be sent from: the GLASSIX_FILES_FOLDER setting the server was started with. Nothing else sets it.
    readonly filesFolder?: string,
  ) {}

  // The departments a request goes to: the one that was named, by name or id, or all of the user's.
  async departments(wanted?: string): Promise<Place[]> {
    const all = await this.all();
    if (all.length === 0) {
      throw new UserError('This user is in no department, so there is nothing to work on.');
    }

    if (!wanted?.trim()) {
      if (all.length > MAX_DEPARTMENTS_AT_ONCE) {
        throw new UserError(`This user is in ${all.length} departments, too many to ask at once. Name one department, by its name or id: who_am_i lists them.`, 'department_needed');
      }

      return all;
    }

    // An id counts only when it is the whole text, or follows the department's own name. An id inside any other text is not taken as a department.
    const [, itsName, id] = BY_ID.exec(wanted.trim()) ?? [];
    const name = folded(plainText(itsName ?? wanted, 100));
    const matches = all.filter((department) => (id ? department.id.toLowerCase() === id.toLowerCase() && (!itsName || folded(department.name) === name) : folded(department.name) === name));
    if (matches.length === 0) {
      const shown = plainText(wanted, 100).replaceAll('"', '\'');
      const ofId = id && itsName ? all.find((department) => department.id.toLowerCase() === id.toLowerCase()) : undefined;
      // A name and an id that disagree are never resolved to either. Saying whose id it is saves a look through the list.
      throw new UserError(ofId
        ? `"${shown}" gives a name and an id that do not belong to one department: that id is the department ${ofId.label}. Give the name or the id of the one you mean.`
        : `This user has no department "${shown}". ${closeNames(name, all)}Give a department's whole name or its whole id: who_am_i lists the departments.`);
    }

    if (matches.length > 1) {
      throw new UserError(`${matches.length} departments have that name. Name the one you mean by its id: ${matches.map((department) => department.label).join(', ')}.`);
    }

    return matches;
  }

  // The single department something new is made in: the one that was named, or the user's only one.
  async one(wanted?: string): Promise<Place> {
    const count = (await this.all()).length;
    if (!wanted?.trim() && count > 1) {
      throw new UserError(`This user is in ${count} departments. Name the department to use, by its name or id: who_am_i lists them.`, 'department_needed');
    }

    return (await this.departments(wanted))[0] as Place;
  }

  async call(department: Department, { method, path, query, body, raw, maxAnswerBytes = MAX_API_ANSWER_BYTES, timeoutMs = API_TIMEOUT_MS, isFile = false }: ApiRequest): Promise<unknown> {
    if (!PATH.test(path)) {
      throw new Error('The path of a request is not one this server builds.');
    }

    const fullPath = `${API}/${path}${query ? `?${new URLSearchParams(query)}` : ''}`;
    for (let attempt = 1; ; attempt++) {
      stopIfCancelled();
      const bearer = await this.session.accessToken(department.id);
      const family = await this.session.family();
      // Getting a token can take a while, and the call may have been cancelled meanwhile.
      stopIfCancelled();
      const { status, body: answer, isUnread, file } = await this.send({ method, path: fullPath, body, ...(raw ? { raw } : {}), bearer, family, timeoutMs, maxAnswerBytes, ...(isFile ? { isFile } : {}) });
      // Some endpoints answer a change with no content.
      if (SUCCESS.includes(status)) {
        if (isFile) {
          if (!file) {
            throw new UserError(UNEXPECTED_ANSWER, 'unexpected');
          }

          return file;
        }

        // A page that is not JSON did not come from the API, whatever its status says: nothing is known about the request.
        if (isUnread) {
          throw new UserError(UNEXPECTED_ANSWER, 'unexpected');
        }

        return answer;
      }

      // Glassix can end an access token before its time, for example when the user's sessions are ended. One new token is tried.
      if (status !== 401 || attempt === 2) {
        throw apiError(status, answer, [bearer]);
      }

      this.session.forgetAccessToken(department.id, bearer);
    }
  }

  // A request that changes something. It is sent once. A refusal says that nothing was changed, before Glassix's own words.
  // When the answer does not say whether Glassix made the change, the message says so, so that nobody repeats it blindly.
  async change(department: Department, request: ApiRequest): Promise<unknown> {
    try {
      return await this.call(department, request);
    } catch (error) {
      if (!(error instanceof UserError)) {
        throw error;
      }

      if (error.code === 'unreachable' || error.code === 'unexpected') {
        throw new UserError(`${error.message.replace(/ Try again later\.$/, '')} It is not known whether Glassix made the change: check before trying again.`, error.code);
      }

      throw REFUSED.includes(error.code) ? new UserError(error.message.replace(/^([^.:]*)([.:])/, '$1, so nothing was changed$2'), error.code) : error;
    }
  }

  // Whether something that was not found in one department can be looked for in the user's others.
  async canLookThrough(): Promise<boolean> {
    return (await this.all()).length <= MAX_DEPARTMENTS_AT_ONCE;
  }

  // Marks something that a second call would make a second time, such as a note or a new conversation. The same thing asked for again within a minute is refused,
  // with the words the caller gives: a call is repeated by mistake far more often than on purpose. The entry is returned so that its key can be given back when
  // nothing was made, and so that what was made can be named in the refusal.
  onlyOnce(what: string, refusal: (earlier: string) => string): { key: string; is: string } {
    // Only a fingerprint is kept.
    const key = createHash('sha256').update(what).digest('base64');
    const now = this.now();
    this.made = this.made.filter(({ at }) => at > now - SAME_TEXT_MS);
    const earlier = this.made.find((entry) => entry.key === key);
    if (earlier) {
      throw new UserError(refusal(earlier.is), 'sent_twice');
    }

    const entry = { at: now, key, is: '' };
    this.made.push(entry);

    return entry;
  }

  // The signed-in user's user name: what "me" stands for.
  async me(): Promise<string> {
    const userName = (await this.session.userName()).trim();
    if (!userName) {
      throw new UserError('Glassix did not say who is signed in, so "me" cannot be used here. Give the user\'s user name or id.');
    }

    return userName;
  }

  // The signed-in user's id: what "me" stands for where Glassix takes an id only.
  async myId(): Promise<string> {
    const userId = await this.session.userId();
    if (!userId) {
      throw new UserError('Glassix did not give the signed-in user\'s id, so "me" cannot be used here. Give the user\'s id: list_users shows the ids.');
    }

    return userId;
  }

  // Counts one message that is about to go to a person, and refuses it past the limit.
  // With a text, it also refuses a message whose text was counted in the last minute: the same words and files to the same conversation, sent twice by mistake.
  // The entry is returned so that a message Glassix refused can give its key back.
  countMessage(text = '', to: 'conversation' | 'number' = 'conversation'): { key: string } {
    // Only a fingerprint of the text is kept, not the text.
    const key = text ? createHash('sha256').update(text).digest('base64') : '';
    const now = this.now();
    while (this.messages.length > 0 && (this.messages[0] as { at: number }).at <= now - 3_600_000) {
      this.messages.shift();
    }

    const lastMinute = this.messages.filter(({ at }) => at > now - SAME_TEXT_MS);
    if (key && lastMinute.some((message) => message.key === key)) {
      throw new UserError(to === 'number'
        ? 'This message was already given for this number less than a minute ago, so it was not sent again. Glassix cannot tell whether the first one arrived. To send the same message once more, wait a minute.'
        : 'This message was already given for this conversation less than a minute ago, so it was not sent again. Read the conversation to see whether the customer got it. To send the same message once more, wait a minute.', 'sent_twice');
    }

    // Each limit is named with how long to wait: a minute and an hour are not the same answer to the user.
    if (this.messages.length >= MAX_MESSAGES_AN_HOUR) {
      const next = new Date(Math.ceil(((this.messages[0] as { at: number }).at + 3_600_000) / 60_000) * 60_000).toISOString().replace(/:\d\d\.\d+Z$/, 'Z');

      throw new UserError(`The connector sends at most ${MAX_MESSAGES_AN_HOUR} messages to people in an hour, and that many were sent in the last hour, so this one was not sent. The next one can go after ${next} (UTC).`, 'rate_limited');
    }

    if (lastMinute.length >= MAX_MESSAGES_A_MINUTE) {
      throw new UserError(`The connector sends at most ${MAX_MESSAGES_A_MINUTE} messages to people in a minute, and that many were sent in the last minute, so this one was not sent. The next one can go in about ${Math.max(1, Math.ceil(((lastMinute[0] as { at: number }).at + SAME_TEXT_MS - now) / 1000))} seconds. It also sends at most ${MAX_MESSAGES_AN_HOUR} in an hour.`, 'rate_limited');
    }

    const counted = { at: now, key };
    this.messages.push(counted);

    return counted;
  }

  // A list that is kept for a while after it was read.
  // "isFresh" reads it anew, for when what was kept turned out to lack something.
  listed(department: Department, path: string, maxAgeMs: number, isFresh = false, query?: Record<string, string>): Promise<unknown> {
    const key = `${department.id} ${path}${query ? `?${new URLSearchParams(query)}` : ''}`;
    const kept = this.lists.get(key);
    if (!isFresh && kept && kept.until > this.now()) {
      return kept.value;
    }

    for (const [oldKey, old] of this.lists) {
      if (old.until <= this.now()) {
        this.lists.delete(oldKey);
      }
    }

    const value = this.call(department, { method: 'GET', path, ...(query ? { query } : {}) });
    this.lists.set(key, { value, until: this.now() + maxAgeMs });
    // A failed read is not kept. A newer entry under the same key is left alone.
    value.catch(() => this.lists.get(key)?.value === value && this.lists.delete(key));

    return value;
  }

  // The user's departments. What was kept in memory belongs to one sign-in: when another one is saved, by this process or by another, it is dropped first.
  private async all(): Promise<Place[]> {
    const signIn = await this.session.signInId();
    if (signIn !== this.signIn) {
      this.lists.clear();
      this.homes.clear();
      this.signIn = signIn;
    }

    return labelled(await this.session.departments());
  }

  // Sends the same request to every department given, at once. A department that fails does not hide the others: its failure becomes a note. When all fail, the first failure is the answer.
  async each<T>(departments: Place[], work: (department: Place) => Promise<T>): Promise<{ answers: { department: Place; value: T }[]; notes: string[] }> {
    const settled = await Promise.allSettled(departments.map(work));
    const answers: { department: Place; value: T }[] = [];
    const failures: { department: Place; error: unknown }[] = [];
    settled.forEach((result, index) => {
      const department = departments[index] as Place;
      if (result.status === 'fulfilled') {
        answers.push({ department, value: result.value });
      } else {
        failures.push({ department, error: result.reason });
      }
    });

    const unexpected = failures.find(({ error }) => !(error instanceof UserError));
    if (unexpected || (answers.length === 0 && failures.length > 0)) {
      throw (unexpected ?? failures[0])?.error;
    }

    // The answer then holds the other departments only, whatever it says about there being more.
    return { answers, notes: failures.map(({ department, error }) => `${department.label} could not be read, so this answer is not complete: ${(error as UserError).message}`) };
  }

  remember(what: string, department: Department): void {
    this.homes.delete(what);
    this.homes.set(what, department.id);
    if (this.homes.size > MAX_REMEMBERED) {
      this.homes.delete(this.homes.keys().next().value as string);
    }
  }

  // The department a change to one thing goes to: the one that was named, the user's only one, or the one the thing was last seen in.
  // Otherwise it is looked up with a read first, so a change is never tried in a department the thing is not in.
  async home(what: string, wanted: string | undefined, read: (department: Place) => Promise<unknown>): Promise<Place> {
    const all = await this.all();
    if (wanted?.trim() || all.length <= 1) {
      return (await this.departments(wanted))[0] as Place;
    }

    const known = all.find((department) => department.id === this.homes.get(what));
    if (known) {
      return known;
    }

    const { department } = await this.find(what, undefined, read);
    this.remember(what, department);

    return department;
  }

  // Called when the thing turned out not to be in the department.
  forget(what: string, department: Department): void {
    if (this.homes.get(what) === department.id) {
      this.homes.delete(what);
    }
  }

  // Reads one thing that lives in a single department, such as a conversation. With no department named, the one it was last seen in is asked first, and then the others.
  async find<T>(what: string, wanted: string | undefined, read: (department: Place) => Promise<T>): Promise<{ department: Place; value: T }> {
    const isElsewhere = (error: unknown) => error instanceof UserError && error.code === 'not_found';
    if (wanted?.trim()) {
      const [department] = await this.departments(wanted) as [Place];
      try {
        return { department, value: await read(department) };
      } catch (error) {
        throw isElsewhere(error) ? new UserError(`No ${what} was found in the department ${department.label}. It may be in another department.`, 'not_found') : error;
      }
    }

    const all = await this.all();
    const home = all.find((department) => department.id === this.homes.get(what));
    if (home) {
      try {
        return { department: home, value: await read(home) };
      } catch (error) {
        if (!isElsewhere(error)) {
          throw error;
        }
      }
    }

    const others = all.filter((department) => department !== home);
    if (others.length > MAX_DEPARTMENTS_AT_ONCE) {
      throw new UserError(`This user is in ${all.length} departments, too many to look through for one ${what.split(' ')[0]}. Name the department it is in, by its name or id: the answer it came from names it, and who_am_i lists the departments. When it is not known, ask the user.`, 'department_needed');
    }

    const settled = await Promise.allSettled(others.map(read));
    const found = settled.findIndex((result) => result.status === 'fulfilled');
    if (found !== -1) {
      return { department: others[found] as Place, value: (settled[found] as PromiseFulfilledResult<T>).value };
    }

    const failure = settled.find((result) => result.status === 'rejected' && !isElsewhere(result.reason)) as PromiseRejectedResult | undefined;
    throw failure?.reason ?? new UserError(`No ${what} was found in ${all.length === 1 ? 'your department' : 'your departments'}.`, 'not_found');
  }
}

const REASON_KEYS = ['title', 'message', 'error', 'detail', 'details', 'description'];
const MAX_RAW_REASON_LENGTH = 80;

// A channel's provider often gives its reason as a record. The words a person can read are taken from it; anything else is given as it came.
function providerReason(text: string): string {
  const found: string[] = [];
  const read = (value: unknown, depth: number): void => {
    if (depth > 3 || typeof value !== 'object' || value === null) {
      return;
    }

    for (const [key, inner] of Array.isArray(value) ? value.slice(0, 5).map((each) => ['', each] as const) : Object.entries(value)) {
      if (typeof inner === 'string' && REASON_KEYS.includes(key) && inner.trim()) {
        found.push(inner.trim().replace(/[.:]+$/, ''));
      } else {
        read(inner, depth + 1);
      }
    }
  };

  try {
    read(JSON.parse(text.slice(0, 10_000)), 0);
  } catch {
    // Plain words. Only their start is given: a provider's own text can hold account numbers and the like.
    return text.slice(0, MAX_RAW_REASON_LENGTH);
  }

  // A record with none of the known words is not given: it is not written for a reader.
  return [...new Set(found)].slice(0, 4).join(': ');
}

// Turns a refusal of the public API into a message the user can act on. The API has several shapes for the reason, depending on the endpoint.
export function apiError(status: number, body: unknown, own: string[] = []): UserError {
  const { message, ErrorMessage: errorMessage, errorMessage: itsMessage, Message: otherMessage, errors, title, error: errorText, serviceProviderError } = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  // The same reason can come once for every field it is about.
  const invalid = typeof errors === 'object' && errors !== null ? [...new Set(Object.values(errors).flat().filter((reason) => typeof reason === 'string'))].join(' ') : '';
  const reason = [invalid, message, errorMessage, itsMessage, otherMessage, title, errorText].find((text): text is string => typeof text === 'string' && text.trim().length > 0);
  // When a message could not be sent, the channel's own reason comes beside Glassix's.
  // The provider's words are another party's text. They are quoted and named, so that they cannot be read as the connector's own.
  const said = typeof serviceProviderError === 'string' ? plainText(withoutSecrets(providerReason(serviceProviderError), own), MAX_DETAIL_LENGTH).replaceAll('"', '\'') : '';
  // A provider's "invalid token" reads like a broken sign-in. It is the department's channel that its provider refuses, so that is said.
  const provider = said ? ` (the channel's provider said: "${said}"; that is about the department's channel at its provider, not about the user's sign-in)` : '';
  const detail = reason ? ` Glassix said: ${plainText(withoutSecrets(reason, own), MAX_DETAIL_LENGTH)}${provider}` : '';

  switch (status) {
    case 400:
      // A file link that gave Glassix no file: nothing was sent, and the user can check the link.
      return new UserError(`Glassix did not accept the request.${detail}${reason && /could not be downloaded/i.test(reason) ? ' Check with the user that the link opens the file itself with no sign-in, and that the department allows this kind of file.' : ''}`, 'bad_request');
    case 401:
      return new UserError(`Glassix did not accept the sign-in for this department.${detail}`, 'unauthorized');
    case 403:
      // With no reason from Glassix, the refusal may come from the firewall in front of it and not from the user's role.
      return new UserError(detail ? `This user is not allowed to do that in this department.${detail}` : 'Glassix refused the request (HTTP 403): this user may not be allowed to do that in this department, or the request holds a text that Glassix blocks.', 'forbidden');
    case 404:
      return new UserError(`Glassix did not find it.${detail}`, 'not_found');
    case 429:
      // The hourly limit of the list by date answers with these words only.
      return reason === 'Rate limit exceeded'
        ? new UserError('The hourly limit of this kind of request to Glassix was reached. Try again within the hour.', 'rate_limited')
        : new UserError('The limit of requests to Glassix was reached. Wait a minute and try again.', 'rate_limited');
    default:
      return new UserError(`Glassix answered with an error (HTTP ${status}).${detail} Try again later.`, 'unexpected');
  }
}
