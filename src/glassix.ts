// The Glassix public API as the signed-in user. Every request serves one department, as the API works, so a question about several departments is one request to each.
import { UserError } from './config.js';
import { plainText } from './format.js';
import type { Send } from './http.js';
import type { Department, Session } from './tokens.js';

// A department with the text that tells it apart: its name, and its id too when another department has the same name.
export interface Place extends Department {
  label: string;
}

export interface ApiRequest {
  method: 'GET' | 'POST';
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
const GUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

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

  constructor(
    private readonly send: Send,
    private readonly session: Pick<Session, 'accessToken' | 'departments' | 'family' | 'forgetAccessToken' | 'signInId'>,
    private readonly now: () => number = Date.now,
  ) {}

  // The departments a request goes to: the one that was named, by name or id, or all of the user's.
  async departments(wanted?: string): Promise<Place[]> {
    const all = await this.all();
    if (all.length === 0) {
      throw new UserError('This user is in no department, so there is nothing to read.');
    }

    if (!wanted?.trim()) {
      if (all.length > MAX_DEPARTMENTS_AT_ONCE) {
        throw new UserError(`This user is in ${all.length} departments, too many to ask at once. Name one department, by its name or id: who_am_i lists them.`, 'department_needed');
      }

      return all;
    }

    const id = GUID.exec(wanted)?.[0].toLowerCase();
    const name = plainText(wanted, 100).toLowerCase();
    const matches = all.filter((department) => (id ? department.id.toLowerCase() === id : department.name.toLowerCase() === name));
    if (matches.length === 0) {
      throw new UserError(`This user has no department "${plainText(wanted, 100)}". who_am_i lists the departments.`);
    }

    if (matches.length > 1) {
      throw new UserError(`${matches.length} departments have that name. Name the one you mean by its id: ${matches.map((department) => department.label).join(', ')}.`);
    }

    return matches;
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
      if (status === 200) {
        return answer;
      }

      // Glassix can end an access token before its time, for example when the user's sessions are ended. One new token is tried.
      if (status !== 401 || attempt === 2) {
        throw apiError(status, answer);
      }

      this.session.forgetAccessToken(department.id, bearer);
    }
  }

  // A list that is kept for a while after it was read.
  listed(department: Department, path: string, maxAgeMs: number): Promise<unknown> {
    const key = `${department.id} ${path}`;
    const kept = this.lists.get(key);
    if (kept && kept.until > this.now()) {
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

  // Reads one thing that lives in a single department, such as a conversation. With no department named, the one it was last seen in is asked first, and then the others.
  async find<T>(what: string, wanted: string | undefined, read: (department: Place) => Promise<T>): Promise<{ department: Place; value: T }> {
    if (wanted?.trim()) {
      const [department] = await this.departments(wanted) as [Place];

      return { department, value: await read(department) };
    }

    const all = await this.all();
    const home = all.find((department) => department.id === this.homes.get(what));
    const isElsewhere = (error: unknown) => error instanceof UserError && error.code === 'not_found';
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

// Turns a refusal of the public API into a message the user can act on. The API has several shapes for the reason, depending on the endpoint.
export function apiError(status: number, body: unknown): UserError {
  const { message, ErrorMessage: errorMessage, Message: otherMessage, errors, title } = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const invalid = typeof errors === 'object' && errors !== null ? Object.values(errors).flat().filter((reason) => typeof reason === 'string').join(' ') : '';
  const reason = [invalid, message, errorMessage, otherMessage, title].find((text): text is string => typeof text === 'string' && text.trim().length > 0);
  const detail = reason ? ` Glassix said: ${plainText(reason, MAX_DETAIL_LENGTH)}` : '';

  switch (status) {
    case 400:
      return new UserError(`Glassix did not accept the request.${detail}`, 'bad_request');
    case 401:
      return new UserError(`Glassix did not accept the sign-in for this department.${detail}`, 'unauthorized');
    case 403:
      return new UserError(`This user is not allowed to do that in this department.${detail}`, 'forbidden');
    case 404:
      return new UserError(`Glassix did not find it.${detail}`, 'not_found');
    case 429:
      // The hourly limit of the list by date answers with these words only.
      return reason === 'Rate limit exceeded'
        ? new UserError('The hourly limit of this kind of request to Glassix was reached. Try again within the hour.', 'rate_limited')
        : new UserError('The limit of requests to Glassix was reached. Wait a minute and try again.', 'rate_limited');
    default:
      return new UserError(`Glassix answered with an error (HTTP ${status}). Try again later.`, 'unexpected');
  }
}
