// Shapes what Glassix returns into short answers for the model.
// Names, subjects and messages are written by customers and other people, so every text is cleaned and cut before it leaves, and no address of a file is passed on.

export type Json = Record<string, unknown>;

// An answer is kept under this many bytes of JSON, so it fits in one tool result.
const MAX_ANSWER_BYTES = 60_000;
const MAX_LABEL_LENGTH = 200;
// As long as Glassix lets a summary be.
const MAX_SUMMARY_LENGTH = 2_000;
// A field is read back whole: the tools that write one take up to this many characters.
const MAX_FIELD_LENGTH = 4_000;
const MAX_CHANGES = 20;
const MAX_CHANGE_LENGTH = 500;
const MAX_MESSAGE_LENGTH = 4_000;
const MAX_REPLY_LENGTH = 2_000;
const UNASSIGNED = '00000000-0000-0000-0000-000000000000';
// A text longer than this is cut before it is cleaned, so that cleaning always takes a short, bounded time.
const MAX_RAW_LENGTH = 100_000;
const MAX_HTML_LENGTH = 1_000_000;
// Lists inside one item, such as the tags of a conversation, are cut at this many.
const MAX_INNER_ITEMS = 50;
// Characters a reader does not see: control and format characters, everything Unicode marks as ignorable (fillers, selectors, tag characters), and halves of a broken character.
const UNSEEN = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Cs}]/gu;
// Of those, a text keeps the two joiners that some scripts and emoji need, the two selectors that say whether a sign is drawn as an emoji,
// and the two marks that set the direction of mixed text. The tools that write take the same ones, so what was written is what is read. A message keeps its line breaks too.
const MARKS = ['\u{200C}', '\u{200D}', '\u{200E}', '\u{200F}', '\u{FE0E}', '\u{FE0F}'];
const KEPT = new Set(['\n', ...MARKS]);
const KEPT_IN_A_LINE = new Set(MARKS);

// A mark belongs inside a word, once. Emails pad their opening lines with joiners and spaces, which would use up the room of the text.
const withoutPadding = (text: string): string => text
  .replace(/[\u{200C}\u{200D}\u{200E}\u{200F}]{2,}/gu, (run) => run.charAt(0))
  .replace(/(?<![^\s])[\u{200C}\u{200D}]|[\u{200C}\u{200D}](?![^\s])/gu, '');

// Glassix keeps the text of a field and of a message as html: it writes these three in place of the characters. A text is read back as it was written.
const fromGlassix = (text: string): string => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, '\u{A0}');

// One plain, short line: for names, subjects and other labels.
export function plainText(text: string, maxLength: number): string {
  const seen = text.slice(0, MAX_RAW_LENGTH).replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}\p{Cs}]/gu, (character) => (KEPT_IN_A_LINE.has(character) ? character : ''));

  return withoutPadding(seen).replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ').trim().slice(0, maxLength);
}

// Text that keeps its line breaks: for messages.
// Glassix's own words are passed on in an error, and a faulty endpoint could put a token into them. Nothing shaped like one is passed on, and never one of the connector's own.
export function withoutSecrets(text: string, own: string[] = []): string {
  // The connector's own token is found also when the text breaks it with blanks or line ends, as a wrapped error text does.
  const broken = (secret: string): RegExp => new RegExp([...secret].map((letter) => letter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*'), 'g');
  const cleared = own.filter((secret) => secret.length >= 8).reduce((result, secret) => result.replace(broken(secret), '[removed]'), text);

  // A word of plain language is not taken for a secret: a secret has a digit, a capital letter inside it, or is long.
  const isSecret = (value: string): boolean => value.length >= 20 || /[0-9]/.test(value) || /[a-z][A-Z]/.test(value);

  return cleared
    // A signed token, also one that a line end breaks after a dot.
    .replace(/\beyJ[A-Za-z0-9_-]{5,}\s?\.\s?[A-Za-z0-9_-]{5,}(?:\s?\.\s?[A-Za-z0-9_-]+|\.)?/g, '[removed]')
    .replace(/\bBearer\s*[:=]?\s*[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [removed]')
    .replace(/\bBasic\s*[:=]?\s*([A-Za-z0-9+/]{8,}={0,2})/gi, (all: string, value: string) => (isSecret(value) ? 'Basic [removed]' : all))
    // A value that is named as a token, a secret or a password.
    .replace(/\b(api[_ -]?key|(?:access|refresh|id)?[_-]?token|(?:client[_-]?)?secret|password)(["']?\s*[:=]\s*["']?)([A-Za-z0-9._~+/=-]{6,})/gi,
      (all: string, name: string, between: string, value: string) => (isSecret(value) ? `${name}${between}[removed]` : all))
    // Access tokens of Meta, long runs of hex digits, and long runs of the letters of an encoded key.
    .replace(/\bEAA[A-Za-z0-9]{20,}/g, '[removed]')
    .replace(/\b[0-9a-f]{40,}\b/gi, (value: string) => (/[a-f]/i.test(value) && /[0-9]/.test(value) ? '[removed]' : value))
    .replace(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{40,}(?![A-Za-z0-9_-])/g, (value: string) => (/[0-9]/.test(value) && /[a-z]/.test(value) && /[A-Z]/.test(value) ? '[removed]' : value));
}

// The names, of those a list has, that are close to a name it does not have: the same in another letter case, one inside the other, or a slip of up to two letters apart.
// The closest come first. For telling the model what the user may have meant, so that it can ask instead of guessing through a long list.
export function closeTo(asked: string, names: string[], most = 5): { names: string[]; more: number } {
  const fold = (name: string): string => name.normalize('NFKC').trim().toLowerCase();
  const wanted = fold(asked);
  const close = wanted.length < 3 ? [] : [...new Set(names)]
    .map((name) => ({ name, folded: fold(name) }))
    .map(({ name, folded }) => ({ name, distance: folded === wanted ? 0 : folded.includes(wanted) || (folded.length >= 3 && wanted.includes(folded)) ? 1 + Math.abs(folded.length - wanted.length) / 100 : editDistance(folded, wanted, 2) }))
    .filter(({ distance }) => distance <= 2)
    .sort((one, other) => one.distance - other.distance || one.name.localeCompare(other.name));

  return { names: close.slice(0, most).map(({ name }) => name), more: Math.max(0, close.length - most) };
}

// How many letters have to be changed, added or left out to make one text into the other, up to a limit: for telling a slip of the hand from another name.
export function editDistance(one: string, other: string, limit: number): number {
  if (Math.abs(one.length - other.length) > limit) {
    return limit + 1;
  }

  let row = Array.from({ length: other.length + 1 }, (_, index) => index);
  for (let i = 1; i <= one.length; i++) {
    const next = [i];
    for (let j = 1; j <= other.length; j++) {
      next.push(Math.min((row[j] as number) + 1, (next[j - 1] as number) + 1, (row[j - 1] as number) + (one[i - 1] === other[j - 1] ? 0 : 1)));
    }

    row = next;
  }

  return Math.min(row[other.length] as number, limit + 1);
}

export function cleanText(text: string, maxLength: number): string {
  const clean = text
    .slice(0, MAX_RAW_LENGTH)
    .replace(/\r\n?|[\p{Zl}\p{Zp}]/gu, '\n')
    .replace(/\t/g, ' ')
    .replace(UNSEEN, (character) => (KEPT.has(character) ? character : ''))
    .replace(/[^\n]+/g, withoutPadding)
    .replace(/ {2,}/g, ' ')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const length = Math.max(clean.length, text.length > MAX_RAW_LENGTH ? text.length : 0);

  return length > maxLength ? `${clean.slice(0, maxLength)}… [${length - maxLength} more characters cut]` : clean;
}

const ENTITIES = new Map([['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"], ['nbsp', ' ']]);
const TAG_NAME = /[/!?]?([a-z][a-z0-9]*)/iy;
// Tags that end a line, and tags whose content is not text to read.
const LINE_TAGS = new Set(['p', 'div', 'tr', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const END_OF_UNREAD = new Map(['style', 'script', 'head', 'title'].map((name) => [name, new RegExp(`</${name}\\s*>`, 'gi')]));

// A message that came as html only, such as some emails, read as text. It goes through the html once, from start to end.
// Whatever is inside a tag or a comment is dropped, also when the tag never ends: an attribute can hold the address of a file, or text no reader of the message sees.
export function htmlToText(html: string): string {
  const source = html.slice(0, MAX_HTML_LENGTH);
  let text = '';
  let at = 0;
  while (at < source.length) {
    const open = source.indexOf('<', at);
    if (open === -1) {
      text += source.slice(at);
      break;
    }

    text += source.slice(at, open);
    if (source.startsWith('<!--', open)) {
      const end = source.indexOf('-->', open + 4);
      at = end === -1 ? source.length : end + 3;
      continue;
    }

    TAG_NAME.lastIndex = open + 1;
    const name = TAG_NAME.exec(source)?.[1]?.toLowerCase();
    if (!name) {
      // A "<" that starts no tag is text.
      text += '<';
      at = open + 1;
      continue;
    }

    const close = endOfTag(source, open + 1);
    if (close === -1) {
      break;
    }

    at = close + 1;
    const isClosing = source[open + 1] === '/';
    const endOfUnread = isClosing ? undefined : END_OF_UNREAD.get(name);
    if (endOfUnread) {
      endOfUnread.lastIndex = at;
      if (!endOfUnread.exec(source)) {
        break;
      }

      at = endOfUnread.lastIndex;
    } else if (name === 'br' || (isClosing && LINE_TAGS.has(name))) {
      text += '\n';
    }
  }

  return text.replace(/&(#\d{1,7}|#x[0-9a-f]{1,6}|[a-z]{1,10});/gi, (whole, name: string) => {
    const code = /^#x/i.test(name) ? Number.parseInt(name.slice(2), 16) : name.startsWith('#') ? Number(name.slice(1)) : NaN;

    return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ENTITIES.get(name.toLowerCase()) ?? whole;
  });
}

// The place of the ">" that ends a tag, past any quoted attribute value. -1 when the tag never ends.
function endOfTag(source: string, from: number): number {
  let quote = '';
  for (let index = from; index < source.length; index++) {
    const character = source[index] as string;
    if (quote) {
      quote = character === quote ? '' : quote;
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === '>') {
      return index;
    }
  }

  return -1;
}

const object = (value: unknown): Json => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const some = (value: unknown): unknown[] => list(value).slice(0, MAX_INNER_ITEMS);
const label = (value: unknown, maxLength = MAX_LABEL_LENGTH): string =>
  typeof value === 'string' ? plainText(value, maxLength) : typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
// Glassix writes "Undefined" where a channel is not known.
const channel = (value: unknown): string => (value === 'Undefined' ? '' : label(value));
// An id of all zeros stands for "none".
const id = (value: unknown): string => (value === UNASSIGNED ? '' : label(value, 40));
const labels = (value: unknown): string[] => some(value).map((item) => label(item)).filter(Boolean);
// A longer one-line text, such as a field. When it is cut, it says so.
function longLabel(value: unknown, maxLength: number): string {
  const whole = typeof value === 'string' ? plainText(value, MAX_RAW_LENGTH) : '';

  return whole.length > maxLength ? `${whole.slice(0, maxLength)}… [${whole.length - maxLength} more characters cut]` : whole;
}
// Glassix sends year 1 for a date that has not happened, such as the closing time of an open conversation.
// Every time is shown to the second, in UTC, whatever fraction the endpoint gave.
export const date = (value: unknown): string => (label(value, 40).startsWith('0001-') ? '' : label(value, 40).replace(/\.\d+(?=Z|[+-]\d|$)/, ''));

// Leaves out everything empty, so an answer holds only what there is to read.
function compact(value: Json): Json {
  return Object.fromEntries(
    Object.entries(value).filter(([, field]) => field !== undefined && field !== null && field !== '' && !(Array.isArray(field) && field.length === 0)
      && !(typeof field === 'object' && !Array.isArray(field) && Object.keys(field as Json).length === 0)),
  );
}

function ownerOf(owner: unknown): string {
  const { id: ownerId, UserName: userName } = object(owner);

  return label(userName) || id(ownerId) || 'unassigned';
}

// The owner's id is what search_conversations takes as a filter. It is left out when the owner is already shown by it.
function ownerIdOf(owner: unknown): string {
  const { id: ownerId, UserName: userName } = object(owner);

  return label(userName) ? id(ownerId) : '';
}

function participantOf(participant: unknown): Json {
  const { name, identifier, protocolType, userName, contactId, type } = object(participant);

  return type === 'User'
    ? compact({ agent: label(userName) || label(name) })
    : compact({ name: label(name), identifier: label(identifier), channel: channel(protocolType), contactId: id(contactId) });
}

const isPresent = (participant: unknown): boolean => object(participant).isDeleted !== true;
const hasContent = (value: Json): boolean => Object.keys(value).length > 0;

// The other end of a move: the conversation's id there and the department's id, which every tool takes as a department.
function movedOf(ticketId: unknown, departmentId: unknown): Json | undefined {
  return typeof ticketId === 'number' && Number.isInteger(ticketId) && ticketId > 0 ? compact({ conversationId: ticketId, department: id(departmentId) }) : undefined;
}

// Where a conversation went when it was moved, or nothing: for the tools that would otherwise tell the user to reopen the closed copy.
export function movedTo(ticket: unknown): { conversationId: number; department: string } | undefined {
  const found = movedOf(object(ticket).movedToTicketId, object(ticket).movedToDepartmentId);

  return found ? { conversationId: found.conversationId as number, department: typeof found.department === 'string' ? found.department : '' } : undefined;
}

// A move makes a new conversation and sets this time to the moment of the move, though the customer wrote nothing then.
// So on a conversation that came by a move, a time within half a minute of its opening is not the customer's, and is not given: the greeting follows the move by a few seconds.
const MOVE_MARGIN_MS = 30_000;
export function customerLastWroteOf(ticket: unknown): string {
  const source = object(ticket);
  const wrote = Date.parse(String(source.lastCustomerMessageDateTime ?? ''));
  const opened = Date.parse(String(source.open ?? ''));

  return movedOf(source.movedFromTicketId, source.movedFromDepartmentId) && Math.abs(wrote - opened) <= MOVE_MARGIN_MS ? '' : date(source.lastCustomerMessageDateTime);
}

// A conversation as lists show it: who, what state, and when. The department is the name the user knows it by.
export function conversationOf(ticket: unknown, department: string): Json {
  const source = object(ticket);
  const participants = some(source.participants).filter(isPresent);

  return compact({
    id: typeof source.id === 'number' ? source.id : undefined,
    department,
    state: label(source.state),
    subject: typeof source.field1 === 'string' ? label(fromGlassix(source.field1)) : '',
    owner: ownerOf(source.owner),
    ownerId: ownerIdOf(source.owner),
    customers: participants.filter((participant) => object(participant).type !== 'User').map(participantOf).filter(hasContent),
    channel: channel(source.primaryProtocolType),
    tags: labels(source.tags),
    opened: date(source.open),
    lastActivity: date(source.lastActivity),
    closed: date(source.close),
    // When the customer last wrote in this conversation. WhatsApp takes a plain message only within 24 hours of the customer's last one.
    customerLastWrote: customerLastWroteOf(source),
    // A move makes a new conversation in the other department and closes this one. Glassix names both ends, so each can be found from the other.
    movedTo: movedOf(source.movedToTicketId, source.movedToDepartmentId),
    movedFrom: movedOf(source.movedFromTicketId, source.movedFromDepartmentId),
    // A summary can hold several lines.
    summary: typeof object(source.ticketSummary).value === 'string' ? cleanText(object(source.ticketSummary).value as string, MAX_SUMMARY_LENGTH) : '',
  });
}

// A text that is, or was meant to be, one of Glassix's records: it opens like one and names a field.
const isRecord = (text: string): boolean => /^[^\p{L}\p{N}]*[[{]/u.test(text) && /"\s*:/.test(text);

// A note's text field is a record that holds the start of the note. This reads the note from it, for a note that came without html.
// A record that cannot be read is left out: shown as it is, it would pass on the ids inside it. A note that is plain words is shown.
function noteText(text: unknown): string {
  if (typeof text !== 'string') {
    return '';
  }

  try {
    const record: unknown = JSON.parse(text.slice(0, MAX_RAW_LENGTH));
    if (typeof record !== 'object' || record === null || Array.isArray(record)) {
      return text;
    }

    const inner = (record as Json).text;

    return typeof inner === 'string' ? inner : '';
  } catch {
    return isRecord(text) ? '' : text;
  }
}

// An event's text is Glassix's own record of it, as JSON. Only what a reader needs is taken from it: who did it, the new and the old value, and for a snooze the time.
// Ids, full names and the addresses of files stay out.
function eventOf(text: unknown): Json {
  if (typeof text !== 'string' || !text.trim()) {
    return {};
  }

  let record: unknown;
  try {
    record = JSON.parse(text.slice(0, MAX_RAW_LENGTH));
  } catch {
    // A record that cannot be read is left out whole: shown as it is, it would pass on the ids inside it. Plain words are shown.
    return isRecord(text) ? {} : { text: cleanText(text, MAX_MESSAGE_LENGTH) };
  }

  if (typeof record !== 'object' || record === null) {
    // A record wrapped once more as a text is still a record.
    return typeof record === 'string' && isRecord(record) ? {} : { text: cleanText(text, MAX_MESSAGE_LENGTH) };
  }

  const value = (item: unknown, maxLength = MAX_FIELD_LENGTH): string =>
    typeof item === 'string' ? cleanText(fromGlassix(item), maxLength) : typeof item === 'number' || typeof item === 'boolean' ? String(item) : Array.isArray(item) ? labels(item).join(', ') : '';
  if (Array.isArray(record)) {
    // One change of the fields can name every field with its old and new text, so each is kept short.
    return {
      changes: record.slice(0, MAX_CHANGES).map((change) => {
        const { fieldName, nextValue, previousValue } = object(change);

        return compact({ field: label(fieldName), value: value(nextValue, MAX_CHANGE_LENGTH), previous: value(previousValue, MAX_CHANGE_LENGTH) });
      }).filter(hasContent),
    };
  }

  const { byUserName, toUserName, toUserId, nextValue, previousValue, awakeOn, nextDepartmentName, originalDepartmentName } = object(record);

  return {
    by: label(byUserName),
    to: label(toUserName) || (toUserId === UNASSIGNED ? 'nobody' : ''),
    value: value(nextValue),
    previous: value(previousValue),
    // Glassix writes this time in the department's own time zone, without naming it.
    untilDepartmentTime: label(awakeOn, 40),
    // A move names the departments as Glassix calls them, which can differ from the name the user knows one by.
    toDepartment: label(nextDepartmentName),
    fromDepartment: label(originalDepartmentName),
  };
}

// A plain message, and the messages Glassix writes to the customer itself, such as the greeting and the closing message.
const isToCustomer = (kind: unknown): boolean => typeof kind === 'string' && kind.endsWith('Message');

// The files of a message, each by its name and kind only. A file's address is a link that opens the file for anyone who holds it, so it stays out.
export const filesOf = (attachments: unknown): string[] => some(attachments).map((attachment) => {
  const { originalFileName, fileIdentifier, type: kind } = object(attachment);

  return [label(originalFileName) || label(fileIdentifier), label(kind)].filter(Boolean).join(', ');
}).filter(Boolean);

const MAX_BUTTON_LENGTH = 100;
const MAX_REASON_LENGTH = 300;
const MAX_LINK_SHOWN = 300;
// A link as a reader may see it: its place without the query and the fragment, which can carry a token. Anything that is not a web link is not shown.
function shownLink(value: unknown): string {
  try {
    const { protocol, host, pathname } = new URL(typeof value === 'string' ? value.trim().slice(0, 4_000) : '');

    return protocol === 'https:' || protocol === 'http:' ? plainText(`${protocol}//${host}${pathname === '/' ? '' : pathname}`, MAX_LINK_SHOWN) : '';
  } catch {
    return '';
  }
}

// The cards and buttons of a message, which Glassix keeps beside its text: the cards' own words, and each button as one line a reader can follow.
// A reply button is its title, a link button its title and the place it opens, a phone button its title and number. Pictures are not shown.
export function buttonsOf(payload: unknown): { text: string; buttons: string[] } {
  const { templates, quickReplies } = object(payload);
  const words: string[] = [];
  const buttons: string[] = [];
  const titled = (value: unknown): string => (typeof value === 'string' ? plainText(fromGlassix(value), MAX_BUTTON_LENGTH) : '');
  for (const card of some(templates)) {
    const { title, subtitle, buttons: cardButtons, itemsList } = object(card);
    words.push(...[title, subtitle].map((value) => (typeof value === 'string' ? cleanText(fromGlassix(value), MAX_MESSAGE_LENGTH) : '')).filter(Boolean));
    for (const button of [...some(cardButtons), ...some(object(itemsList).items)]) {
      const { title: buttonTitle, type: kind, uri, phoneNumber } = object(button);
      const shown = titled(buttonTitle);
      const link = kind === 'web_url' ? shownLink(uri) : '';
      const phone = kind === 'phone_number' ? label(phoneNumber, 40) : '';
      const line = link ? `${shown || 'Link'} (link: ${link})` : phone ? `${shown || 'Call'} (phone: ${phone})` : shown;
      if (line) {
        buttons.push(line);
      }
    }
  }

  buttons.push(...some(quickReplies).map((reply) => titled(object(reply).title)).filter(Boolean));

  return { text: words.join('\n\n'), buttons: buttons.slice(0, MAX_INNER_ITEMS) };
}

// Why a message did not reach the customer, in the words of the channel's provider, where Glassix gives them.
// They are another party's text: one line, with no secret in it and no quotation mark of its own.
export function failedReason(reason: unknown): string {
  return typeof reason === 'string' ? plainText(withoutSecrets(fromGlassix(reason)), MAX_REASON_LENGTH).replaceAll('"', '\'') : '';
}

function messageOf(transaction: unknown): Json {
  const { dateTime, type, text, html, status, statusReason, fromParticipant, fromProtocolType, attachments, payload } = object(transaction);
  const sender = object(fromParticipant);
  const isNote = type === 'Note';
  const isMessage = isToCustomer(type);
  const fromHtml = typeof html === 'string' && html.trim() ? htmlToText(html) : '';
  // A message with buttons keeps its words in its card, and often has no text of its own.
  const cards = isMessage ? buttonsOf(payload) : { text: '', buttons: [] };
  const own = typeof text === 'string' && text.trim() ? fromGlassix(text) : fromHtml;
  // Glassix keeps a note whole in its html only.
  const body = isNote ? fromHtml || noteText(text) : !isMessage ? '' : [own, cards.text].filter((part, index, parts) => part.trim() && parts.indexOf(part) === index).join('\n\n');
  const files = filesOf(attachments);

  return compact({
    at: date(dateTime),
    // A plain message is the usual case and is not labelled. A note is seen by agents only. The other kinds are events, such as a change of owner, and come from the system.
    kind: type === 'Message' ? '' : label(type),
    from: sender.type === 'User' ? compact({ agent: label(sender.userName) || label(sender.name) })
      : sender.type === 'Client' ? compact({ customer: label(sender.name) || label(sender.identifier) })
        : {},
    // The channel a customer wrote on. What an agent writes goes out on the conversation's channel.
    channel: sender.type === 'Client' ? channel(fromProtocolType) : '',
    text: cleanText(body, MAX_MESSAGE_LENGTH),
    ...(isMessage || isNote ? {} : eventOf(text)),
    // Where a message is on its way to the customer. Notes and events have no such thing.
    status: isMessage ? label(status) : '',
    statusReason: isMessage ? failedReason(statusReason) : '',
    attachments: files,
    buttons: cards.buttons,
    // A message with neither text, file nor button is not an empty message: it holds something the connector cannot read, such as a location or a sticker.
    ...(isMessage && !body.trim() && files.length === 0 && cards.buttons.length === 0 ? { unreadable: true } : {}),
  });
}

// Glassix lists what happened in the order it stored it, which for two changes of the same moment is not always the order of their times.
// One without a readable time stays behind the one it followed.
function inOrder(transactions: unknown[]): unknown[] {
  let last = 0;
  const timed = transactions.map((transaction) => {
    const at = Date.parse(String(object(transaction).dateTime ?? ''));
    last = Number.isNaN(at) ? last : at;

    return { transaction, at: last };
  });

  return timed.sort((one, other) => one.at - other.at).map(({ transaction }) => transaction);
}

// One conversation with its messages, oldest first. When they do not all fit, the newest are kept.
export function fullConversationOf(ticket: unknown, department: string, maxMessages: number, isMessagesOnly = false): Json {
  const source = object(ticket);
  const all = inOrder(list(source.transactions));
  const transactions = isMessagesOnly ? all.filter((transaction) => object(transaction).type === 'Note' || isToCustomer(object(transaction).type)) : all;
  const head = compact({
    ...conversationOf(source, department),
    agents: some(source.participants).filter((participant) => isPresent(participant) && object(participant).type === 'User').map(participantOf).filter(hasContent),
    // A field can hold several lines, and is read back as it was written.
    fields: compact(Object.fromEntries([2, 3, 4, 5, 6, 7, 8, 9, 10].map((number) => [`field${number}`, typeof source[`field${number}`] === 'string' ? cleanText(fromGlassix(source[`field${number}`] as string), MAX_FIELD_LENGTH) : '']))),
    uniqueArgument: label(source.uniqueArgument),
  });
  const shown = fit(transactions.slice(-maxMessages).map(messageOf), 'newest', MAX_ANSWER_BYTES - size(head)).kept;
  // Glassix itself returns only the newest messages of a very long conversation, and says how many there are.
  const total = typeof source.transactionsCount === 'number' ? Math.max(source.transactionsCount, all.length) : all.length;
  const note = isMessagesOnly
    ? shown.length < transactions.length || all.length < total ? `Only the newest ${shown.length} messages and notes are shown, without the events.` : ''
    : shown.length < total ? `Only the newest ${shown.length} of ${total} messages and events are shown.` : '';

  return {
    ...head,
    messagesInConversation: total,
    ...(note ? { note } : {}),
    messages: shown,
  };
}

export function contactOf(contact: unknown, department: string): Json {
  const { id: contactId, name, identifiers, uniqueArgument, creationDateTime, updateDateTime } = object(contact);

  return compact({
    id: id(contactId),
    department,
    name: label(name),
    identifiers: some(identifiers).filter((identifier) => object(identifier).isDeleted !== true).map((identifier) => {
      const { identifierType, identifier: value, isVerified } = object(identifier);

      return compact({ type: label(identifierType), value: label(value), verified: isVerified === true ? true : undefined });
    }),
    uniqueArgument: label(uniqueArgument),
    created: date(creationDateTime),
    updated: date(updateDateTime),
  });
}

export function userOf(user: unknown): Json {
  const { id: userId, UserName: userName, fullName, type, status, roles, teams, jobTitle } = object(user);

  return compact({
    id: id(userId),
    userName: label(userName),
    fullName: label(fullName),
    jobTitle: label(jobTitle),
    type: type === 'AGENT' ? '' : label(type),
    status: label(status),
    roles: labels(roles),
    teams: some(teams).map((team) => label(object(team).teamName)).filter(Boolean),
  });
}

export function tagOf(tag: unknown): Json {
  const { name, parentTags, allowAgent } = object(tag);

  return compact({ name: label(name), needsTags: labels(parentTags), agentsCannotAdd: allowAgent === false ? true : undefined });
}

export function cannedReplyOf(reply: unknown): Json {
  const { id: replyId, title, text, html, categoryName, culture, autoTags } = object(reply);
  const body = typeof text === 'string' && text.trim() ? text : typeof html === 'string' ? htmlToText(html) : '';

  return compact({ id: typeof replyId === 'number' ? replyId : undefined, title: label(title), category: label(categoryName), language: label(culture, 20), text: cleanText(body, MAX_REPLY_LENGTH), addsTags: labels(autoTags) });
}

export const CHANNEL_KINDS = ['WhatsApp', 'SMS', 'Mail', 'AppleBusinessChat'] as const;

// A channel the department writes to customers from. Glassix says "ticket" where the connector says "conversation".
// Only the four kinds the list is for are taken, each written one way.
// The id of a WhatsApp business account as Glassix gives it for a number: digits, as a text or as a number. Anything else is not passed on.
const ACCOUNT_ID = /^[1-9][0-9]{0,19}$/;
export function channelOf(source: unknown): Json {
  const { protocolType, identifier, name, isDefault, canSendWithoutTicket, whatsappBusinessAccountId } = object(source);
  const account = typeof whatsappBusinessAccountId === 'number' && Number.isSafeInteger(whatsappBusinessAccountId) ? String(whatsappBusinessAccountId) : typeof whatsappBusinessAccountId === 'string' ? whatsappBusinessAccountId.trim() : '';
  const kind = CHANNEL_KINDS.find((each) => typeof protocolType === 'string' && each.toLowerCase() === protocolType.toLowerCase());
  if (!kind || !label(identifier)) {
    return {};
  }

  return compact({
    channel: kind,
    identifier: label(identifier),
    name: label(name),
    isDefault: isDefault === true ? true : undefined,
    canSendWithoutConversation: canSendWithoutTicket === true,
    // Only a WhatsApp number has one, and only where Glassix gives it.
    whatsappBusinessAccountId: kind === 'WhatsApp' && ACCOUNT_ID.test(account) ? account : undefined,
  });
}

const FIELD_KEY = /^field(?:[1-9]|10)$/i;

// One of a department's numbered fields, named as set_fields takes it. Anything that is not one of the ten is left out.
export function fieldOf(field: unknown): Json {
  const { key, title, isEnabled, isRequired } = object(field);
  if (typeof key !== 'string' || !FIELD_KEY.test(key)) {
    return {};
  }

  const name = key.toLowerCase();

  return compact({ field: name === 'field1' ? 'subject' : name, title: label(title), turnedOff: isEnabled === false ? true : undefined, required: isRequired === true ? true : undefined });
}

export function statusOf(status: unknown): Json {
  const { status: name, _doNotDisturb: doNotDisturb } = object(status);

  return compact({ status: label(name), doNotDisturb: typeof doNotDisturb === 'boolean' ? doNotDisturb : undefined });
}

const size = (value: unknown): number => Buffer.byteLength(JSON.stringify(value)) + 1;

// Keeps the items that fit in the budget, from the first on or from the newest back, and says how many were left out.
export function fit<T>(items: T[], keep: 'first' | 'newest', budget = MAX_ANSWER_BYTES): { kept: T[]; leftOut: number } {
  const ordered = keep === 'first' ? items : [...items].reverse();
  const kept: T[] = [];
  let used = 0;
  for (const item of ordered) {
    used += size(item);
    // One item is always kept, so an answer is never empty because of a single long item.
    if (used > budget && kept.length > 0) {
      break;
    }

    kept.push(item);
  }

  return { kept: keep === 'first' ? kept : kept.reverse(), leftOut: items.length - kept.length };
}

// The text of an answer that is one page of conversations. A conversation that is left out of a page would be lost: the next page starts after it.
// So when a page does not fit, its conversations are given without their summaries, and the ones that still do not fit by id and opening time only.
export function pageAnswer(result: Json, conversations: Json[], notes: string[] = []): string {
  const whole = (rows: Json[], extra: string[]): string => JSON.stringify({ ...result, ...(notes.length + extra.length > 0 ? { notes: [...notes, ...extra] } : {}), conversations: rows });
  const fits = (text: string): boolean => Buffer.byteLength(text) <= MAX_ANSWER_BYTES;
  const full = whole(conversations, []);
  if (fits(full)) {
    return full;
  }

  const withoutSummary = 'The summaries were left out so that the whole page fits. get_conversation gives a conversation\'s summary.';
  const slim = conversations.map(({ summary: _summary, ...rest }) => rest);
  const short = conversations.map(({ id, department, opened }) => compact({ id, department, opened }));
  const mixed = (kept: number): string => whole([...slim.slice(0, kept), ...short.slice(kept)], [
    withoutSummary,
    ...(kept < slim.length ? [`The last ${slim.length - kept} conversations of this page are given by id and opening time only, so that none is lost. Read one with get_conversation.`] : []),
  ]);
  // The pages of many departments at once can be too long even so. Then the first ones that fit are given, and the note says how to reach the rest.
  const first = (kept: number): string => whole(short.slice(0, kept), [
    `Only the first ${kept} of ${short.length} conversations fit in one answer, and they are given by id and opening time only. Ask for one department at a time to see them all.`,
  ]);
  // The most rows for which the text fits: the more rows are kept, the longer the text.
  const most = (text: (kept: number) => string, highest: number): number => {
    let low = 0;
    let high = highest;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (fits(text(middle))) {
        low = middle;
      } else {
        high = middle - 1;
      }
    }

    return low;
  };

  return fits(mixed(0)) ? mixed(most(mixed, slim.length)) : first(most(first, short.length - 1));
}

// The text of a tool's answer: the list that fits, and a note when part of it was left out.
export function answer(result: Json, listName: string, items: unknown[], notes: string[] = []): string {
  const { kept, leftOut } = fit(items, 'first', MAX_ANSWER_BYTES - size(result));
  const allNotes = leftOut > 0 ? [...notes, `Only the first ${kept.length} of ${items.length} are shown, to keep the answer short. Narrow the request to see the rest.`] : notes;

  return JSON.stringify({ ...result, ...(allNotes.length > 0 ? { notes: allNotes } : {}), [listName]: kept });
}
