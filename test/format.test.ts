import assert from 'node:assert/strict';
import { test } from 'node:test';
import { answer, cannedReplyOf, cleanText, contactOf, conversationOf, fit, fullConversationOf, htmlToText, plainText, statusOf, tagOf, userOf } from '../src/format.js';

const TICKET = {
  id: 4821,
  departmentId: 'a3452d1e-b055-4677-aa66-858ddc0a1f59',
  field1: 'Refund for order 1001',
  field2: 'gold customer',
  field3: '',
  tags: ['vip', 'refund'],
  owner: { id: '497f6eca-6276-4993-bfeb-53cbbbba6f08', UserName: 'dana@acme.example' },
  state: 'Open',
  open: '2026-12-01T08:00:00Z',
  close: '0001-01-01T00:00:00',
  lastActivity: '2026-12-02T09:30:00Z',
  primaryProtocolType: 'WhatsApp',
  uniqueArgument: 'crm-77',
  details: { iPAddress: '203.0.113.9', userAgent: 'Mozilla/5.0' },
  ticketSummary: { value: 'The customer asks for a refund.' },
  participants: [
    { id: 1, type: 'Client', name: 'Noa Levi', identifier: '15555550123', protocolType: 'WhatsApp', contactId: '7a10856d-6d27-4a2a-a8e9-641d26566dab', isDeleted: false },
    { id: 2, type: 'Client', name: 'Gone', identifier: '15555550100', protocolType: 'SMS', isDeleted: true },
    { id: 3, type: 'User', name: 'Dana', userName: 'dana@acme.example', protocolType: 'Web' },
  ],
  transactionsCount: 3,
  transactions: [
    { dateTime: '2026-12-01T08:00:00Z', type: 'Message', text: 'Hi, I want a refund', status: 'Read', fromProtocolType: 'WhatsApp', fromParticipant: { type: 'Client', name: 'Noa Levi', identifier: '15555550123' },
      attachments: [{ id: 9, type: 'Image', originalFileName: 'receipt.jpg', fileIdentifier: 'x9.jpg', uri: 'https://files.example/x9.jpg?signature=SECRET', thumbnails: ['https://files.example/t.jpg?signature=SECRET'] }] },
    { dateTime: '2026-12-01T08:05:00Z', type: 'Note', text: 'Checked the order', fromParticipant: { type: 'User', userName: 'dana@acme.example', name: 'Dana' } },
    { dateTime: '2026-12-01T08:06:00Z', type: 'Message', text: '', html: '<p>Done &amp; sent.</p><style>p{color:red}</style>', fromParticipant: { type: 'User', userName: 'dana@acme.example' } },
  ],
};

test('a label is one plain, short line', () => {
  assert.equal(plainText('  Noa\r\n\u202ELevi\u200B\t(VIP)  ', 100), 'Noa Levi (VIP)');
  assert.equal(plainText('abcdef', 3), 'abc');
});

test('a message keeps its line breaks and loses the characters that hide text', () => {
  const hidden = `Hello\u0007 there\u{E0049}\u{E0047}\u202E\r\nsecond line\u2028third\n\n\n\nlast\u0000`;

  assert.equal(cleanText(hidden, 1000), 'Hello there\nsecond line\nthird\n\nlast');
  // Letters that join or shape other letters stay: some languages need them.
  assert.equal(cleanText('می\u200Cخواهم', 1000), 'می\u200Cخواهم');
});

test('the invisible padding of an email is removed', () => {
  assert.equal(cleanText(`Open your messages.\n\n${'\u{200C}  '.repeat(300)}\nSee you`, 1000), 'Open your messages.\n\nSee you');
  assert.equal(cleanText('a    b \u{200D} c', 1000), 'a b c');
});

test('a long message is cut and says so', () => {
  assert.equal(cleanText('a'.repeat(50), 10), `${'a'.repeat(10)}… [40 more characters cut]`);
});

test('html is read as text', () => {
  assert.equal(htmlToText('<div>One<br>Two</div><script>alert(1)</script><p>A &lt;b&gt; &amp; &#39;c&#x27; &nbsp;&unknown;</p>').trim(), 'One\nTwo\nA <b> & \'c\'  &unknown;');
});

test('a conversation in a list is short and holds no technical details', () => {
  assert.deepEqual(conversationOf(TICKET, 'Support'), {
    id: 4821,
    department: 'Support',
    state: 'Open',
    subject: 'Refund for order 1001',
    owner: 'dana@acme.example',
    customers: [{ name: 'Noa Levi', identifier: '15555550123', channel: 'WhatsApp', contactId: '7a10856d-6d27-4a2a-a8e9-641d26566dab' }],
    channel: 'WhatsApp',
    tags: ['vip', 'refund'],
    opened: '2026-12-01T08:00:00Z',
    lastActivity: '2026-12-02T09:30:00Z',
    summary: 'The customer asks for a refund.',
  });
});

test('a conversation with no owner says so', () => {
  assert.equal(conversationOf({ id: 1, owner: { id: '00000000-0000-0000-0000-000000000000', UserName: '' } }, 'Support').owner, 'unassigned');
  assert.equal(conversationOf({ id: 1, owner: null }, 'Support').owner, 'unassigned');
});

test('an answer that is not the expected shape becomes an empty one, not an error', () => {
  assert.deepEqual(conversationOf('nonsense', 'Support'), { department: 'Support', owner: 'unassigned' });
  assert.deepEqual(conversationOf({ id: '7; drop', field1: { nested: true }, tags: 'vip', participants: 'x' }, 'Support'), { department: 'Support', owner: 'unassigned' });
});

test('a full conversation has its messages, notes and file names, and never the address of a file', () => {
  const full = fullConversationOf(TICKET, 'Support', 100);

  assert.deepEqual(full.agents, [{ agent: 'dana@acme.example' }]);
  assert.deepEqual(full.fields, { field2: 'gold customer' });
  assert.equal(full.uniqueArgument, 'crm-77');
  assert.equal(full.messagesInConversation, 3);
  assert.equal(full.note, undefined);
  assert.deepEqual(full.messages, [
    { at: '2026-12-01T08:00:00Z', from: { customer: 'Noa Levi' }, channel: 'WhatsApp', text: 'Hi, I want a refund', status: 'Read', attachments: ['receipt.jpg, Image'] },
    { at: '2026-12-01T08:05:00Z', kind: 'Note', from: { agent: 'dana@acme.example' }, text: 'Checked the order' },
    { at: '2026-12-01T08:06:00Z', from: { agent: 'dana@acme.example' }, text: 'Done & sent.' },
  ]);
  assert.doesNotMatch(JSON.stringify(full), /SECRET|files\.example|203\.0\.113|Mozilla/);
});

test('only the newest messages are kept when fewer are asked for, or when they do not fit', () => {
  const newest = fullConversationOf(TICKET, 'Support', 1);
  assert.equal((newest.messages as unknown[]).length, 1);
  assert.equal(newest.note, 'Only the newest 1 of 3 messages and events are shown.');

  // Glassix left out the older messages of a very long conversation.
  assert.equal(fullConversationOf({ ...TICKET, transactionsCount: 900 }, 'Support', 600).note, 'Only the newest 3 of 900 messages and events are shown.');

  const long = { id: 1, transactions: Array.from({ length: 200 }, (_, index) => ({ dateTime: '2026-12-01T08:00:00Z', type: 'Message', text: `${index} ${'x'.repeat(3000)}` })) };
  const fitted = fullConversationOf(long, 'Support', 600);
  const messages = fitted.messages as { text: string }[];
  assert.ok(messages.length > 5 && messages.length < 200);
  assert.ok(messages.at(-1)!.text.startsWith('199 '));
  assert.ok(Buffer.byteLength(JSON.stringify(fitted)) < 64_000);
});

test('contacts, users, tags, canned replies and statuses are short', () => {
  assert.deepEqual(contactOf({
    id: '4b84cc1c-dfa5-4a4b-99d9-75063b13f429', name: 'Nella', imageUri: 'https://files.example/p.jpg', creationDateTime: '2020-11-13T19:17:11Z', updateDateTime: '2020-11-14T19:17:11Z',
    identifiers: [{ identifierType: 'MailAddress', identifier: 'nella@customer.example', isVerified: true, isDeleted: false }, { identifierType: 'PhoneNumber', identifier: '1', isDeleted: true }],
  }, 'Sales'), {
    id: '4b84cc1c-dfa5-4a4b-99d9-75063b13f429', department: 'Sales', name: 'Nella',
    identifiers: [{ type: 'MailAddress', value: 'nella@customer.example', verified: true }], created: '2020-11-13T19:17:11Z', updated: '2020-11-14T19:17:11Z',
  });
  assert.deepEqual(userOf({ id: 'u1', UserName: 'dana@acme.example', fullName: 'Dana Cohen', type: 'AGENT', status: 'Online', roles: ['SystemUser'], teams: [{ teamId: 't', teamName: 'West' }], gender: 'Undefined' }),
    { id: 'u1', userName: 'dana@acme.example', fullName: 'Dana Cohen', status: 'Online', roles: ['SystemUser'], teams: ['West'] });
  assert.deepEqual(userOf({ id: 'u2', UserName: 'bot@acme.example', type: 'BOT' }), { id: 'u2', userName: 'bot@acme.example', type: 'BOT' });
  assert.deepEqual(tagOf({ name: 'vip', color: '#fff', parentTags: ['customer'], allowAgent: false, isDeleted: false }), { name: 'vip', needsTags: ['customer'], agentsCannotAdd: true });
  assert.deepEqual(tagOf({ name: 'info', parentTags: [], allowAgent: true }), { name: 'info' });
  assert.deepEqual(cannedReplyOf({ id: 2, title: 'Welcome', text: 'Thank you for joining!', html: '<p>Thank you for joining!</p>', rank: 13, autoTags: ['new'], categoryName: 'Customers', culture: 'en-US' }),
    { id: 2, title: 'Welcome', category: 'Customers', language: 'en-US', text: 'Thank you for joining!', addsTags: ['new'] });
  assert.deepEqual(statusOf({ status: 'Break', _status: 2, _doNotDisturb: true }), { status: 'Break', doNotDisturb: true });
  assert.deepEqual(statusOf({ status: 'Online', _status: 10, _doNotDisturb: false }), { status: 'Online' });
});

test('a list is cut to what fits, from the first on or from the newest back, and one item always stays', () => {
  const items = ['a'.repeat(10), 'b'.repeat(10), 'c'.repeat(10)];

  assert.deepEqual(fit(items, 'first', 30), { kept: items.slice(0, 2), leftOut: 1 });
  assert.deepEqual(fit(items, 'newest', 30), { kept: items.slice(1), leftOut: 1 });
  assert.deepEqual(fit(items, 'first', 1), { kept: items.slice(0, 1), leftOut: 2 });
  assert.deepEqual(fit([], 'first', 1), { kept: [], leftOut: 0 });
});

test('an answer says when part of a list was left out', () => {
  const rows = Array.from({ length: 300 }, (_, index) => ({ id: index, text: 'x'.repeat(500) }));
  const text = answer({ hasMore: false }, 'rows', rows, ['Sales could not be read: wait.']);
  const parsed = JSON.parse(text) as { hasMore: boolean; notes: string[]; rows: unknown[] };

  assert.ok(Buffer.byteLength(text) < 62_000);
  assert.ok(parsed.rows.length > 50 && parsed.rows.length < 300);
  assert.deepEqual(parsed.notes, ['Sales could not be read: wait.', `Only the first ${parsed.rows.length} of 300 are shown, to keep the answer short. Narrow the request to see the rest.`]);
  assert.equal(answer({}, 'rows', [1, 2]), '{"rows":[1,2]}');
});

test('characters that nobody sees are removed from messages and labels', () => {
  const unseen = 'pay\u{200B}ment\u{00AD} to\u{FEFF} me\u{E0100}\u{FE01} now\u{2060}\u{061C}\u{200E}';

  assert.equal(cleanText(unseen, 1000), 'payment to me now');
  assert.equal(plainText(unseen, 1000), 'payment to me now');
  // The emoji form of a character, and a family of people joined into one emoji, stay as written in a message.
  assert.equal(cleanText('\u{2764}\u{FE0F} \u{1F468}\u{200D}\u{1F469}', 1000), '\u{2764}\u{FE0F} \u{1F468}\u{200D}\u{1F469}');
});

test('html keeps nothing of what is inside a tag or a comment', () => {
  assert.equal(htmlToText('<img alt="a>b" src="https://files.example/x.jpg?signature=SECRET">Seen'), 'Seen');
  assert.equal(htmlToText("<a href='https://files.example/?a=1>2&signature=SECRET'>link</a>"), 'link');
  assert.equal(htmlToText('Before<!-- a > hidden instruction -->After'), 'BeforeAfter');
  assert.equal(htmlToText('Shown<style>p { color: red }'), 'Shown');
  assert.equal(htmlToText('Shown<SCRIPT type="x">alert(1)</script >, and this'), 'Shown, and this');
  assert.equal(htmlToText('Shown<img src="https://files.example/x.jpg?signature=SECRET'), 'Shown');
  assert.equal(htmlToText('Shown<!-- never closed'), 'Shown');
  assert.equal(htmlToText('1 < 2 and 3 <= 4 <3'), '1 < 2 and 3 <= 4 <3');
  assert.equal(htmlToText('<!DOCTYPE html><title>T</title><H1>Big</H1><p>one<BR/>two</p>').trim(), 'Big\none\ntwo');
  assert.equal(htmlToText('&constructor; &toString; &#0; &#x110000; &#99999999;'), '&constructor; &toString; &#0; &#x110000; &#99999999;');
});

test('hostile text of any size is cleaned in a moment', () => {
  const started = Date.now();
  const hostile = [' '.repeat(2_000_000), '\u{200C} '.repeat(300_000), 'a\u{200C}'.repeat(300_000), `a${'\u{200C}'.repeat(99_000)}b`, `a${'\u{200D}\u{200C}'.repeat(49_000)}b`, '\t'.repeat(500_000), '<'.repeat(500_000), '<style'.repeat(100_000), '<a "'.repeat(100_000), '&'.repeat(500_000), '&#'.repeat(300_000), '\n'.repeat(500_000), '<!--'.repeat(200_000)];
  for (const text of hostile) {
    cleanText(text, 4000);
    plainText(text, 200);
    cleanText(htmlToText(text), 4000);
  }

  fullConversationOf({ id: 1, transactions: hostile.map((text) => ({ type: 'Message', text: '', html: text })) }, 'Support', 600);
  assert.ok(Date.now() - started < 5_000, `took ${Date.now() - started} ms`);
});

test('a very long message is cut before it is cleaned, and says how long it was', () => {
  const cut = cleanText('a'.repeat(250_000), 100);

  assert.equal(cut, `${'a'.repeat(100)}… [249900 more characters cut]`);
});

test('a conversation with very many tags, customers or files shows the first of them', () => {
  const crowded = conversationOf({ id: 1, tags: Array.from({ length: 500 }, (_, index) => `tag${index}`), participants: Array.from({ length: 500 }, (_, index) => ({ type: 'Client', name: `c${index}` })) }, 'Support');

  assert.equal((crowded.tags as unknown[]).length, 50);
  assert.equal((crowded.customers as unknown[]).length, 50);
});
