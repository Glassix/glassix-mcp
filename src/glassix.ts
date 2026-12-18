// The Glassix public API as the signed-in user. Every request serves one department, as the API works, so a question about several departments is one request to each.
import { createHash } from 'node:crypto';
import { UserError } from './config.js';
import { plainText } from './format.js';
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
  maxAnswerBytes?: number;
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
const REFUSED = ['bad_request', 'forbidden', 'not_found', 'rate_limited'];
// A department by its id, alone or the way the connector prints it after a name that several departments share: "Sales (id)".
const BY_ID = /^(?:(.*\S)\s*\()?\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*\)?$/i;
const SAME_TEXT_MS = 60_000;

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

  constructor(
    private readonly send: Send,
    private readonly session: Pick<Session, 'accessToken' | 'departments' | 'family' | 'forgetAccessToken' | 'signInId' | 'userId' | 'userName'>,
    private readonly now: () => number = Date.now,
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
    const name = plainText(itsName ?? wanted, 100).toLowerCase();
    const matches = all.filter((department) => (id ? department.id.toLowerCase() === id.toLowerCase() && (!itsName || department.name.toLowerCase() === name) : department.name.toLowerCase() === name));
    if (matches.length === 0) {
      const shown = plainText(wanted, 100).replaceAll('"', '\'');
      const ofId = id && itsName ? all.find((department) => department.id.toLowerCase() === id.toLowerCase()) : undefined;
      // A name and an id that disagree are never resolved to either. Saying whose id it is saves a look through the list.
      throw new UserError(ofId
        ? `"${shown}" gives a name and an id that do not belong to one department: that id is the department ${ofId.label}. Give the name or the id of the one you mean.`
        : `This user has no department "${shown}". Give a department's whole name or its whole id: who_am_i lists the departments.`);
    }

    if (matches.length > 1) {
      throw new UserError(`${matches.length} departments have that name. Name the one you mean by its id: ${matches.map((department) => department.label).join(', ')}.`);
    }

    return matches;
  }

  // The single department something new is made in: the one that was named, or the user's only one.
  async one(wanted?: string): Promise<Place> {
    if (!wanted?.trim() && (await this.all()).length > 1) {
      throw new UserError('This user is in more than one department. Name the department to use, by its name or id: who_am_i lists them.', 'department_needed');
    }

    return (await this.departments(wanted))[0] as Place;
  }

  async call(department: Department, { method, path, query, body, maxAnswerBytes = MAX_API_ANSWER_BYTES }: ApiRequest): Promise<unknown> {
    if (!PATH.test(path)) {
      throw new Error('The path of a request is not one this server builds.');
    }

    const fullPath = `${API}/${path}${query ? `?${new URLSearchParams(query)}` : ''}`;
    for (let attempt = 1; ; attempt++) {
      const bearer = await this.session.accessToken(department.id);
      const family = await this.session.family();
      const { status, body: answer } = await this.send({ method, path: fullPath, body, bearer, family, timeoutMs: API_TIMEOUT_MS, maxAnswerBytes });
      // Some endpoints answer a change with no content.
      if (SUCCESS.includes(status)) {
        return answer;
      }

      // Glassix can end an access token before its time, for example when the user's sessions are ended. One new token is tried.
      if (status !== 401 || attempt === 2) {
        throw apiError(status, answer);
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
  // With a text, it also refuses a message whose text was counted in the last minute: the same words to the same conversation, sent twice by mistake.
  // The entry is returned so that a message Glassix refused can give its key back.
  countMessage(text = ''): { key: string } {
    // Only a fingerprint of the text is kept, not the text.
    const key = text ? createHash('sha256').update(text).digest('base64') : '';
    const now = this.now();
    while (this.messages.length > 0 && (this.messages[0] as { at: number }).at <= now - 3_600_000) {
      this.messages.shift();
    }

    const lastMinute = this.messages.filter(({ at }) => at > now - SAME_TEXT_MS);
    if (key && lastMinute.some((message) => message.key === key)) {
      throw new UserError('This text was already given for this conversation less than a minute ago, so it was not sent again. Read the conversation to see whether the customer got it. To send the same text once more, wait a minute.', 'sent_twice');
    }

    if (this.messages.length >= MAX_MESSAGES_AN_HOUR || lastMinute.length >= MAX_MESSAGES_A_MINUTE) {
      throw new UserError(`The connector sends at most ${MAX_MESSAGES_A_MINUTE} messages to people in a minute and ${MAX_MESSAGES_AN_HOUR} in an hour, and that many were sent. Wait before sending more.`, 'rate_limited');
    }

    const counted = { at: now, key };
    this.messages.push(counted);

    return counted;
  }

  // A list that is kept for a while after it was read.
  // "isFresh" reads it anew, for when what was kept turned out to lack something.
  listed(department: Department, path: string, maxAgeMs: number, isFresh = false): Promise<unknown> {
    const key = `${department.id} ${path}`;
    const kept = this.lists.get(key);
    if (!isFresh && kept && kept.until > this.now()) {
      return kept.value;
    }

    for (const [oldKey, old] of this.lists) {
      if (old.until <= this.now()) {
        this.lists.delete(oldKey);
      }
    }

    const value = this.call(department, { method: 'GET', path });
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

    return { answers, notes: failures.map(({ department, error }) => `${department.label} could not be read: ${(error as UserError).message}`) };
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
      throw new UserError(`This user is in ${all.length} departments, too many to look through. Name the department, by its name or id: who_am_i lists them.`, 'department_needed');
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
    return text;
  }

  return found.length > 0 ? [...new Set(found)].slice(0, 4).join(': ') : text;
}

// Turns a refusal of the public API into a message the user can act on. The API has several shapes for the reason, depending on the endpoint.
export function apiError(status: number, body: unknown): UserError {
  const { message, ErrorMessage: errorMessage, Message: otherMessage, errors, title, serviceProviderError } = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  // The same reason can come once for every field it is about.
  const invalid = typeof errors === 'object' && errors !== null ? [...new Set(Object.values(errors).flat().filter((reason) => typeof reason === 'string'))].join(' ') : '';
  const reason = [invalid, message, errorMessage, otherMessage, title].find((text): text is string => typeof text === 'string' && text.trim().length > 0);
  // When a message could not be sent, the channel's own reason comes beside Glassix's.
  const provider = typeof serviceProviderError === 'string' && serviceProviderError.trim() ? ` (${plainText(providerReason(serviceProviderError), MAX_DETAIL_LENGTH)})` : '';
  const detail = reason ? ` Glassix said: ${plainText(reason, MAX_DETAIL_LENGTH)}${provider}` : '';

  switch (status) {
    case 400:
      return new UserError(`Glassix did not accept the request.${detail}`, 'bad_request');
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
