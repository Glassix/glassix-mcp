// Shapes what Glassix returns into short answers for the model.
// Names, subjects and messages are written by customers and other people, so every text is cleaned and cut before it leaves, and no address of a file is passed on.

export type Json = Record<string, unknown>;

// An answer is kept under this many bytes of JSON, so it fits in one tool result.
const MAX_ANSWER_BYTES = 60_000;
const MAX_LABEL_LENGTH = 200;
const MAX_SUMMARY_LENGTH = 1_000;
const MAX_MESSAGE_LENGTH = 4_000;
const MAX_REPLY_LENGTH = 2_000;
const UNASSIGNED = '00000000-0000-0000-0000-000000000000';
// A text longer than this is cut before it is cleaned, so that cleaning always takes a short, bounded time.
const MAX_RAW_LENGTH = 100_000;
const MAX_HTML_LENGTH = 1_000_000;
// Lists inside one item, such as the tags of a conversation, are cut at this many.
const MAX_INNER_ITEMS = 50;
// Characters a reader does not see: control and format characters, and the selectors that can carry hidden data.
const UNSEEN = /[\p{Cc}\p{Cf}\u{FE00}-\u{FE0D}\u{E0100}-\u{E01EF}]/gu;
// Of those, a message keeps its line breaks and the two joiners that some scripts and emoji need.
const KEPT = new Set(['\n', '\u{200C}', '\u{200D}']);

// One plain, short line: for names, subjects and other labels.
export function plainText(text: string, maxLength: number): string {
  return text.slice(0, MAX_RAW_LENGTH).replace(/[\p{Cf}\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}]/gu, '').replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ').trim().slice(0, maxLength);
}

// Text that keeps its line breaks: for messages.
export function cleanText(text: string, maxLength: number): string {
  const clean = text
    .slice(0, MAX_RAW_LENGTH)
    .replace(/\r\n?|[\p{Zl}\p{Zp}]/gu, '\n')
    .replace(/\t/g, ' ')
    .replace(UNSEEN, (character) => (KEPT.has(character) ? character : ''))
    // A joiner belongs inside a word. Emails pad their opening lines with joiners and spaces, which would use up the room of the message.
    .replace(/[\u{200C}\u{200D}]{2,}/gu, (run) => run.charAt(0))
    .replace(/(?<![^\s])[\u{200C}\u{200D}]|[\u{200C}\u{200D}](?![^\s])/gu, '')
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
// Glassix sends year 1 for a date that has not happened, such as the closing time of an open conversation.
const date = (value: unknown): string => (label(value, 40).startsWith('0001-') ? '' : label(value, 40));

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

function participantOf(participant: unknown): Json {
  const { name, identifier, protocolType, userName, contactId, type } = object(participant);

  return type === 'User'
    ? compact({ agent: label(userName) || label(name) })
    : compact({ name: label(name), identifier: label(identifier), channel: channel(protocolType), contactId: id(contactId) });
}

const isPresent = (participant: unknown): boolean => object(participant).isDeleted !== true;
const hasContent = (value: Json): boolean => Object.keys(value).length > 0;

// A conversation as lists show it: who, what state, and when. The department is the name the user knows it by.
export function conversationOf(ticket: unknown, department: string): Json {
  const source = object(ticket);
  const participants = some(source.participants).filter(isPresent);

  return compact({
    id: typeof source.id === 'number' ? source.id : undefined,
    department,
    state: label(source.state),
    subject: label(source.field1),
    owner: ownerOf(source.owner),
    customers: participants.filter((participant) => object(participant).type !== 'User').map(participantOf).filter(hasContent),
    channel: channel(source.primaryProtocolType),
    tags: labels(source.tags),
    opened: date(source.open),
    lastActivity: date(source.lastActivity),
    closed: date(source.close),
    summary: label(object(source.ticketSummary).value, MAX_SUMMARY_LENGTH),
  });
}

function messageOf(transaction: unknown): Json {
  const { dateTime, type, text, html, status, fromParticipant, fromProtocolType, attachments } = object(transaction);
  const sender = object(fromParticipant);
  const body = typeof text === 'string' && text.trim() ? text : typeof html === 'string' ? htmlToText(html) : '';
  const isMessage = type === 'Message';

  return compact({
    at: date(dateTime),
    // A plain message is the usual case and is not labelled. A note is seen by agents only. The other kinds are events, such as a change of owner, and come from the system.
    kind: isMessage ? '' : label(type),
    from: sender.type === 'User' ? compact({ agent: label(sender.userName) || label(sender.name) })
      : sender.type === 'Client' ? compact({ customer: label(sender.name) || label(sender.identifier) })
        : {},
    channel: channel(fromProtocolType),
    text: cleanText(body, MAX_MESSAGE_LENGTH),
    // Whether a message reached the customer. Events have no such thing.
    status: isMessage ? label(status) : '',
    // The file's name and kind only. Its address is a link that opens the file for anyone who holds it, so it stays out.
    attachments: some(attachments).map((attachment) => {
      const { originalFileName, fileIdentifier, type: kind } = object(attachment);

      return [label(originalFileName) || label(fileIdentifier), label(kind)].filter(Boolean).join(', ');
    }).filter(Boolean),
  });
}

// One conversation with its messages, oldest first. When they do not all fit, the newest are kept.
export function fullConversationOf(ticket: unknown, department: string, maxMessages: number): Json {
  const source = object(ticket);
  const transactions = list(source.transactions);
  const head = compact({
    ...conversationOf(source, department),
    agents: some(source.participants).filter((participant) => isPresent(participant) && object(participant).type === 'User').map(participantOf).filter(hasContent),
    fields: compact(Object.fromEntries([2, 3, 4, 5, 6, 7, 8, 9, 10].map((number) => [`field${number}`, label(source[`field${number}`])]))),
    uniqueArgument: label(source.uniqueArgument),
  });
  const shown = fit(transactions.slice(-maxMessages).map(messageOf), 'newest', MAX_ANSWER_BYTES - size(head)).kept;
  // Glassix itself returns only the newest messages of a very long conversation, and says how many there are.
  const total = typeof source.transactionsCount === 'number' ? Math.max(source.transactionsCount, transactions.length) : transactions.length;

  return {
    ...head,
    messagesInConversation: total,
    ...(shown.length < total ? { note: `Only the newest ${shown.length} of ${total} messages and events are shown.` } : {}),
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

export function statusOf(status: unknown): Json {
  const { status: name, _doNotDisturb: doNotDisturb } = object(status);

  return compact({ status: label(name), doNotDisturb: doNotDisturb === true ? true : undefined });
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

// The text of a tool's answer: the list that fits, and a note when part of it was left out.
export function answer(result: Json, listName: string, items: unknown[], notes: string[] = []): string {
  const { kept, leftOut } = fit(items, 'first', MAX_ANSWER_BYTES - size(result));
  const allNotes = leftOut > 0 ? [...notes, `Only the first ${kept.length} of ${items.length} are shown, to keep the answer short. Narrow the request to see the rest.`] : notes;

  return JSON.stringify({ ...result, ...(allNotes.length > 0 ? { notes: allNotes } : {}), [listName]: kept });
}
