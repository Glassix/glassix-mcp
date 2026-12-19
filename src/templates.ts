// WhatsApp message templates: the texts that Meta approved for a business account, which are the only way to write to a WhatsApp customer who has not written in the last 24 hours.
// The public API has no field for a template. A template is sent as the text of its body with the values filled in: Glassix matches that text to the approved template
// and sends it as one. So the connector builds the text from the approved template itself, and sends nothing that would not match.
import { UserError } from './config.js';
import { cleanText, closeTo, type Json, plainText } from './format.js';
import type { Glassix, Place } from './glassix.js';

export const TEMPLATES_MAX_AGE_MS = 60_000;
// Meta takes a template's text up to this length, with its values.
export const MAX_TEMPLATE_TEXT = 1_024;
// The id of a WhatsApp business account: a number.
export const ACCOUNT = /^[1-9][0-9]{0,19}$/;
// A numbered parameter, which Glassix can fill in. A named one, such as {{first_name}}, it cannot.
const NUMBERED = /\{\{(\d+)\}\}/g;
const NAMED = /\{\{\s*(?!\d+\}\})[^{}]*\}\}/;
const MAX_TEMPLATES = 1_000;

export interface Template {
  name: string;
  language: string;
  status: string;
  category: string;
  // The body as Meta keeps it, with {{1}}, {{2}} where the values go. This is what is filled in and sent.
  body: string;
  header: string;
  footer: string;
  buttons: string[];
  parameters: number;
  // Why Glassix cannot send it from a text, or nothing.
  problem?: string;
}

const object = (value: unknown): Json => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

// A link as a reader may see it: without the query and the fragment.
function shownLink(value: unknown): string {
  try {
    const { protocol, host, pathname } = new URL(text(value).trim().slice(0, 4_000));

    return protocol === 'https:' || protocol === 'http:' ? plainText(`${protocol}//${host}${pathname === '/' ? '' : pathname}`, 300) : '';
  } catch {
    return '';
  }
}

// One template of Meta's list, as the connector works with it. A template with no name or language is left out: it could not be asked for.
export function templateOf(raw: unknown): Template | undefined {
  const { name, language, status, category, components } = object(raw);
  if (typeof name !== 'string' || !name.trim() || typeof language !== 'string' || !language.trim()) {
    return undefined;
  }

  const parts = list(components).map(object);
  const part = (kind: string): Json => parts.find((each) => text(each.type).toUpperCase() === kind) ?? {};
  const header = part('HEADER');
  const headerKind = text(header.format).toUpperCase() || (header.text ? 'TEXT' : '');
  const body = text(part('BODY').text);
  const rawButtons = list(part('BUTTONS').buttons).map(object);
  const numbers = [...body.matchAll(NUMBERED)].map((match) => Number(match[1]));
  const parameters = numbers.length > 0 ? Math.max(...numbers) : 0;
  const problems: [boolean, string][] = [
    [text(status).toUpperCase() !== 'APPROVED', `it is not approved: its status is ${plainText(text(status) || 'not given', 40)}`],
    [!body.trim(), 'it has no text'],
    [NAMED.test(body), 'it has named parameters, which Glassix cannot fill in'],
    [numbers.length > 0 && Array.from({ length: parameters }, (_, index) => index + 1).some((number) => !numbers.includes(number)), 'its parameters are not numbered 1, 2, 3 in a row'],
    [headerKind === 'TEXT' && /\{\{/.test(text(header.text)), 'its header has a parameter, which Glassix cannot fill in'],
    [headerKind === 'LOCATION', 'it has a location header, which Glassix cannot send'],
    [['IMAGE', 'VIDEO', 'DOCUMENT'].includes(headerKind), `its header is ${({ IMAGE: 'a picture', VIDEO: 'a video', DOCUMENT: 'a document' } as Record<string, string>)[headerKind]}, which the connector cannot send yet`],
    [rawButtons.some((button) => /\{\{/.test(text(button.url))), 'it has a link button with a parameter, which Glassix cannot fill in'],
  ];
  const problem = problems.find(([isSo]) => isSo)?.[1];

  return {
    name: plainText(name, 512),
    language: plainText(language, 20),
    status: plainText(text(status), 40),
    category: plainText(text(category), 40),
    body,
    header: headerKind === 'TEXT' ? plainText(text(header.text), 100) : headerKind ? `[${headerKind.toLowerCase()}]` : '',
    footer: plainText(text(part('FOOTER').text), 100),
    buttons: rawButtons.slice(0, 10).map((button) => {
      const title = plainText(text(button.text), 40);
      const kind = text(button.type).toUpperCase();
      const link = kind === 'URL' ? shownLink(button.url) : '';
      const phone = kind === 'PHONE_NUMBER' ? plainText(text(button.phone_number), 40) : '';

      return link ? `${title || 'Link'} (link: ${link})` : phone ? `${title || 'Call'} (phone: ${phone})` : title;
    }).filter(Boolean),
    parameters,
    ...(problem ? { problem } : {}),
  };
}

// A template as the list shows it. Its text is cleaned like every text from Glassix, and keeps its {{1}}, {{2}}.
export function shownTemplate(template: Template, isAll: boolean): Json {
  return Object.fromEntries(Object.entries({
    name: template.name,
    language: template.language,
    category: template.category,
    ...(isAll || template.status !== 'APPROVED' ? { status: template.status } : {}),
    header: template.header,
    text: cleanText(template.body, MAX_TEMPLATE_TEXT + 100),
    footer: template.footer,
    buttons: template.buttons,
    parameters: template.parameters || undefined,
    cannotSend: template.problem ? `The connector cannot send it: ${template.problem}.` : undefined,
  }).filter(([, value]) => value !== undefined && value !== '' && !(Array.isArray(value) && value.length === 0)));
}

// The account's templates, as Meta lists them through Glassix. Glassix lists every status; only approved ones can be sent.
export async function templatesIn(glassix: Glassix, department: Place, account: string, isFresh = false): Promise<Template[]> {
  const value = await glassix.listed(department, 'whatsapp/templates/getall', TEMPLATES_MAX_AGE_MS, isFresh, { whatsappBusinessAccountId: account, useCache: 'true' }).catch((error: unknown) => {
    if (error instanceof UserError && error.code === 'bad_request' && /whatsappBusinessAccountId/i.test(error.message)) {
      throw new UserError(`Glassix has no WhatsApp business account ${account} for this company. Give the id of the account of one of its WhatsApp numbers on Meta's Cloud API or Vonage: list_channels gives it for each WhatsApp number as whatsappBusinessAccountId, and the user finds it in the WhatsApp settings of Glassix or in Meta Business Manager. Numbers on Twilio have no list here.`, 'no_such_account');
    }

    if (error instanceof UserError && error.code === 'not_found') {
      throw new UserError('This workspace\'s Glassix cannot list WhatsApp templates yet.', 'not_yet');
    }

    throw error;
  });
  if (!Array.isArray(value)) {
    throw new UserError('Glassix did not answer with a list of templates. Try again.', 'unexpected');
  }

  return value.slice(0, MAX_TEMPLATES).map(templateOf).filter((template): template is Template => template !== undefined);
}

// The one approved template of that name and language, with its parameters filled in: the exact text that goes to the customer.
export async function filled(glassix: Glassix, department: Place, { whatsappBusinessAccountId: account, name, language, parameters = [] }: { whatsappBusinessAccountId: string; name: string; language: string; parameters?: string[] | undefined }): Promise<{ template: Template; text: string }> {
  const find = (all: Template[]): Template | undefined => all.find((each) => each.name === name.trim() && each.language.toLowerCase() === language.trim().toLowerCase());
  const read = (isFresh: boolean): Promise<Template[]> => templatesIn(glassix, department, account, isFresh).catch((error: unknown) => {
    throw error instanceof UserError ? new UserError(`${error.message.replace(/[.\s]*$/, '.')} Nothing was sent.`, error.code) : error;
  });
  // The list is kept for a minute, and the template may be newer than it.
  const template = find(await read(false)) ?? find(await read(true));
  const asked = `"${plainText(name, 100).replaceAll('"', '\'')}" in ${plainText(language, 20)}`;
  if (!template) {
    // A template's name is taken as written, letter case included. The ones a slip away are named, each with its languages.
    const all = await read(false);
    const close = closeTo(name, all.map((each) => each.name));
    const offered = close.names.map((each) => `"${plainText(each, 100).replaceAll('"', '\'')}" (${[...new Set(all.filter((one) => one.name === each).map((one) => plainText(one.language, 20)))].join(', ')})`);

    throw new UserError(`The WhatsApp business account ${account} has no template ${asked}, so nothing was sent. ${offered.length > 0 ? `Close names, each with its languages: ${offered.join(', ')}${close.more > 0 ? `, and ${close.more} more` : ''}. A template's name is given exactly as it is written there. ` : ''}list_whatsapp_templates shows its templates with their names and languages.`, 'no_such_template');
  }

  if (template.problem) {
    throw new UserError(`The template ${asked} cannot be sent, so nothing was sent: ${template.problem}.`, 'template_not_sendable');
  }

  if (parameters.length !== template.parameters) {
    throw new UserError(`The template ${asked} takes ${template.parameters === 0 ? 'no parameters' : template.parameters === 1 ? '1 parameter' : `${template.parameters} parameters`}, and ${parameters.length} ${parameters.length === 1 ? 'was' : 'were'} given, so nothing was sent.`, 'wrong_parameters');
  }

  // Each {{n}} becomes the n-th value, and nothing else changes. A value's blanks at its ends and its runs of blanks are taken out first: the answer shows a text without them,
  // and WhatsApp refuses a value with many blanks in a row. So the text the assistant showed the user is the text that goes out.
  const message = template.body.replace(NUMBERED, (_, number: string) => (parameters[Number(number) - 1] as string).trim().replace(/[ \u00a0]{2,}/g, ' '));
  if (message.length > MAX_TEMPLATE_TEXT) {
    throw new UserError(`With these values the template's text has ${message.length} characters, and WhatsApp takes at most ${MAX_TEMPLATE_TEXT}, where most emoji count as two. Nothing was sent: give shorter values.`, 'too_long');
  }

  return { template, text: message };
}
