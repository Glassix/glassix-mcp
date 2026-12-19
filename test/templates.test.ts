import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { UserError } from '../src/config.js';
import type { Glassix } from '../src/glassix.js';
import type { HttpRequest } from '../src/http.js';
import { READ_TOOLS } from '../src/tools.js';
import { WRITE_TOOLS } from '../src/writes.js';
import { fake, SALES, SUPPORT } from './fake.js';

type Answer = { status: number; body: unknown };

async function run(glassix: Glassix, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const tool = [...READ_TOOLS, ...WRITE_TOOLS].find((each) => each.name === name)!;

  return JSON.parse(await tool.run(glassix, z.object(tool.input).strict().parse(args)));
}

const pathOf = (request: HttpRequest) => request.path.replace('/api/v1.2/', '').split('?')[0]!;
const queryOf = (request: HttpRequest) => Object.fromEntries(new URLSearchParams(request.path.split('?')[1] ?? ''));
const sent = (requests: HttpRequest[]) => requests.map((request) => `${request.method} ${pathOf(request)}`);

const ACCOUNT = '102938475610';
const body = (text: string) => ({ type: 'BODY', text });
const template = (name: string, components: unknown[], more: Record<string, unknown> = {}) => ({ id: `id-${name}`, name, language: 'en_US', status: 'APPROVED', category: 'UTILITY', components, ...more });
// As Glassix lists an account's templates: every status, each language apart.
const TEMPLATES = [
  template('order_ready', [
    { type: 'HEADER', format: 'TEXT', text: 'Your order' },
    body('Hi {{1}}, your order {{2}} is ready.\nPick it up at {{3}}.'),
    { type: 'FOOTER', text: 'Acme shop' },
    { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Thanks' }, { type: 'URL', text: 'Track', url: 'https://www.example.com/track?ref=SECRET' }, { type: 'PHONE_NUMBER', text: 'Call us', phone_number: '+15555550100' }] },
  ]),
  template('order_ready', [body('שלום {{1}}, ההזמנה {{2}} מוכנה. איסוף ב-{{3}}.')], { language: 'he' }),
  template('no_values', [body('We are open again.')]),
  template('promo_draft', [body('Sale {{1}}')], { status: 'PENDING', category: 'MARKETING' }),
  template('named', [body('Hi {{first_name}}')]),
  template('gap', [body('A {{1}} and {{3}}')]),
  template('picture', [{ type: 'HEADER', format: 'IMAGE', example: { header_handle: ['https://storage.example.com/x.jpg'] } }, body('Look {{1}}')]),
  template('header_value', [{ type: 'HEADER', format: 'TEXT', text: 'For {{1}}' }, body('Hello')]),
  template('place', [{ type: 'HEADER', format: 'LOCATION' }, body('Here')]),
  template('link_value', [body('Pay now'), { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Pay', url: 'https://pay.example.com/{{1}}' }] }]),
  { name: 'no_language', status: 'APPROVED', components: [body('x')] },
];

// Two departments. Conversation 7 is in Support, on the channel a test gives. Glassix answers a send with what was given.
function world(channel = 'WhatsApp', answerOf: (request: HttpRequest) => Answer | undefined = () => undefined) {
  return fake([SALES, SUPPORT], (request, department) => {
    const path = pathOf(request);
    const given = answerOf(request);
    if (given) {
      return given;
    }

    if (path === 'tickets/get/7') {
      return department.id === SUPPORT.id ? { status: 200, body: { id: 7, state: 'Open', primaryProtocolType: channel } } : { status: 404, body: { message: 'Ticket was not found' } };
    }

    if (path === 'whatsapp/templates/getall') {
      return queryOf(request).whatsappBusinessAccountId === ACCOUNT ? { status: 200, body: TEMPLATES } : { status: 400, body: { message: 'Invalid whatsappBusinessAccountId' } };
    }

    return { status: 200, body: { status: 'Pending', dateTime: '2026-12-03T10:00:00Z', text: (request.body as { text?: string }).text } };
  });
}

test('the approved templates of an account are listed with their text, parameters and what keeps one from being sent', async () => {
  const { glassix, state } = world();

  const result = await run(glassix, 'list_whatsapp_templates', { whatsappBusinessAccountId: ACCOUNT, department: 'Sales' });

  assert.deepEqual(state.requests.map((request) => [request.method, pathOf(request), queryOf(request), request.bearer]), [['GET', 'whatsapp/templates/getall', { whatsappBusinessAccountId: ACCOUNT, useCache: 'true' }, 'token-1111-1']]);
  assert.equal(result.department, 'Sales');
  assert.deepEqual(result.templates[0], {
    name: 'order_ready', language: 'en_US', category: 'UTILITY', header: 'Your order', text: 'Hi {{1}}, your order {{2}} is ready.\nPick it up at {{3}}.', footer: 'Acme shop',
    // A link is shown without what follows its ?.
    buttons: ['Thanks', 'Track (link: https://www.example.com/track)', 'Call us (phone: +15555550100)'], parameters: 3,
  });
  assert.deepEqual(result.templates.map((each: any) => [each.name, each.language, each.parameters, each.cannotSend]), [
    ['order_ready', 'en_US', 3, undefined],
    ['order_ready', 'he', 3, undefined],
    ['no_values', 'en_US', undefined, undefined],
    ['named', 'en_US', undefined, 'The connector cannot send it: it has named parameters, which Glassix cannot fill in.'],
    ['gap', 'en_US', 3, 'The connector cannot send it: its parameters are not numbered 1, 2, 3 in a row.'],
    ['picture', 'en_US', 1, 'The connector cannot send it: its header is a picture, which the connector cannot send yet.'],
    ['header_value', 'en_US', undefined, 'The connector cannot send it: its header has a parameter, which Glassix cannot fill in.'],
    ['place', 'en_US', undefined, 'The connector cannot send it: it has a location header, which Glassix cannot send.'],
    ['link_value', 'en_US', undefined, 'The connector cannot send it: it has a link button with a parameter, which Glassix cannot fill in.'],
  ]);
  assert.ok(!/SECRET|storage\.example/.test(JSON.stringify(result)));

  // The list is kept for a minute.
  const pending = await run(glassix, 'list_whatsapp_templates', { whatsappBusinessAccountId: ACCOUNT, department: 'Sales', includeNotApproved: true, search: 'SALE' });
  assert.deepEqual(pending.templates, [{ name: 'promo_draft', language: 'en_US', category: 'MARKETING', status: 'PENDING', text: 'Sale {{1}}', parameters: 1, cannotSend: 'The connector cannot send it: it is not approved: its status is PENDING.' }]);
  assert.deepEqual((await run(glassix, 'list_whatsapp_templates', { whatsappBusinessAccountId: ACCOUNT, department: 'Sales', language: 'HE' })).templates.map((each: any) => each.language), ['he']);
  assert.equal(state.requests.length, 1);
  state.clock += 61_000;
  await run(glassix, 'list_whatsapp_templates', { whatsappBusinessAccountId: ACCOUNT, department: 'Sales' });
  assert.equal(state.requests.length, 2);

  const none = await run(glassix, 'list_whatsapp_templates', { whatsappBusinessAccountId: ACCOUNT, department: 'Sales', search: 'sale' });
  assert.deepEqual(none.templates, []);

  // A language given alone finds its regions too, and a language the account does not have is answered with the ones it has.
  const english = await run(glassix, 'list_whatsapp_templates', { whatsappBusinessAccountId: ACCOUNT, department: 'Sales', language: 'en' });
  assert.ok(english.templates.length > 0 && english.templates.every((each: any) => each.language.startsWith('en')));
  const french = await run(glassix, 'list_whatsapp_templates', { whatsappBusinessAccountId: ACCOUNT, department: 'Sales', language: 'French' });
  assert.deepEqual(french.templates, []);
  assert.match(JSON.stringify(french), /No template is in the language \\"French\\"\. The account's templates are in: [a-zA-Z_, ]*en_US/);
});

test('an account that is not the company\'s, or that is not a number, is refused with what to give', async () => {
  const { glassix, state } = world();

  await assert.rejects(run(glassix, 'list_whatsapp_templates', { whatsappBusinessAccountId: '999', department: 'Sales' }), (error: UserError) => error.code === 'no_such_account' && /Meta Business Manager/.test(error.message));
  for (const account of ['acme', '12 34', '0123', '1'.repeat(21), 'https://evil.example']) {
    assert.throws(() => z.object(READ_TOOLS.find((tool) => tool.name === 'list_whatsapp_templates')!.input).strict().parse({ whatsappBusinessAccountId: account }), account);
  }

  await assert.rejects(run(glassix, 'list_whatsapp_templates', { whatsappBusinessAccountId: ACCOUNT }), (error: UserError) => error.code === 'department_needed');
  assert.equal(state.requests.length, 1);

  const older = world('WhatsApp', (request) => (pathOf(request) === 'whatsapp/templates/getall' ? { status: 404, body: null } : undefined));
  await assert.rejects(run(older.glassix, 'list_whatsapp_templates', { whatsappBusinessAccountId: ACCOUNT, department: 'Sales' }), (error: UserError) => error.code === 'not_yet');
});

const ORDER = { whatsappBusinessAccountId: ACCOUNT, name: 'order_ready', language: 'en_US', parameters: ['Dana', '#1001', 'the $& shop'] };
const ORDER_TEXT = 'Hi Dana, your order #1001 is ready.\nPick it up at the $& shop.';

test('a template goes into a WhatsApp conversation as its approved text with the values filled in, and the answer gives that text', async () => {
  const { glassix, state } = world();

  const result = await run(glassix, 'send_message', { conversationId: 7, department: 'Support', whatsAppTemplate: ORDER });

  assert.deepEqual(result, { done: 'Message sent.', conversationId: 7, department: 'Support', status: 'Pending', at: '2026-12-03T10:00:00Z', template: 'order_ready (en_US)', text: ORDER_TEXT });
  assert.deepEqual(state.requests.map((request) => [request.method, pathOf(request), request.body]), [
    ['GET', 'tickets/get/7', undefined],
    ['GET', 'whatsapp/templates/getall', undefined],
    ['POST', 'tickets/send/7', { text: ORDER_TEXT, isWhatsAppTemplate: true }],
  ]);
  // The language is the one asked for, in any letter case.
  const hebrew = await run(glassix, 'send_message', { conversationId: 7, department: 'Support', whatsAppTemplate: { ...ORDER, language: 'HE' } });
  assert.equal(hebrew.text, 'שלום Dana, ההזמנה #1001 מוכנה. איסוף ב-the $& shop.');
  // The same template with the same values is a repeat; other values are another message.
  await assert.rejects(run(glassix, 'send_message', { conversationId: 7, department: 'Support', whatsAppTemplate: ORDER }), (error: UserError) => error.code === 'sent_twice');
  await run(glassix, 'send_message', { conversationId: 7, department: 'Support', whatsAppTemplate: { ...ORDER, parameters: ['Dana', '#1002', 'the shop'] } });
  // A template with no parameters takes none.
  assert.equal((await run(glassix, 'send_message', { conversationId: 7, department: 'Support', whatsAppTemplate: { whatsappBusinessAccountId: ACCOUNT, name: 'no_values', language: 'en_US' } })).text, 'We are open again.');
});

test('a template that cannot go out as asked is refused before anything is sent', async () => {
  const { glassix, state } = world();
  const send = (whatsAppTemplate: Record<string, unknown>, more: Record<string, unknown> = {}) => run(glassix, 'send_message', { conversationId: 7, department: 'Support', whatsAppTemplate, ...more });

  for (const [template, code, words] of [
    [{ ...ORDER, name: 'order_gone' }, 'no_such_template', /has no template "order_gone" in en_US/],
    [{ ...ORDER, language: 'fr' }, 'no_such_template', /in fr/],
    [{ ...ORDER, parameters: ['Dana', '#1001'] }, 'wrong_parameters', /takes 3 parameters, and 2 were given/],
    [{ ...ORDER, name: 'no_values' }, 'wrong_parameters', /takes no parameters/],
    [{ ...ORDER, name: 'promo_draft', parameters: ['x'] }, 'template_not_sendable', /not approved/],
    [{ ...ORDER, name: 'named', parameters: [] }, 'template_not_sendable', /named parameters/],
    [{ ...ORDER, parameters: ['Dana', '#1001', 'x'.repeat(1000)] }, 'too_long', /at most 1024/],
    [{ ...ORDER, whatsappBusinessAccountId: '999' }, 'no_such_account', /no WhatsApp business account 999.* Nothing was sent\.$/],
  ] as const) {
    await assert.rejects(send(template), (error: UserError) => error.code === code && words.test(error.message) && /nothing was sent|Give the id/i.test(error.message), JSON.stringify(template));
  }

  // A template that was not found is looked for once more in a fresh list, since it may be newer than the kept one. Nothing was sent.
  assert.ok(changes(state.requests).length === 0);
  assert.ok(sent(state.requests).every((request) => request.startsWith('GET ')));

  for (const [template, more, words] of [
    [{ ...ORDER, parameters: ['Dana\nNew line', '1', '2'] }, {}, /line break/],
    [{ ...ORDER, parameters: ['Dana    Cohen', '1', '2'] }, {}, /four spaces/],
    [{ ...ORDER, parameters: ['', '1', '2'] }, {}, /Give a text/],
    [{ ...ORDER, parameters: [`Dana${String.fromCodePoint(0x202e)}`, '1', '2'] }, {}, /U\+202E/],
    [{ ...ORDER, language: 'en us' }, {}, /language/],
    [{ ...ORDER, whatsappBusinessAccountId: 'acme' }, {}, /digits only/],
    [{ ...ORDER, extra: 1 }, {}, /extra/],
    [ORDER, { text: 'Hello' }, /sent alone/],
    [ORDER, { files: ['https://files.example.com/a.pdf'] }, /sent alone/],
    [ORDER, { buttons: [{ title: 'Yes' }] }, /sent alone/],
  ] as const) {
    const before = state.requests.length;
    await assert.rejects(send(template, more), words, JSON.stringify([template, more]));
    assert.equal(state.requests.length, before);
  }

  // Only a WhatsApp conversation takes a template.
  const mail = world('Mail');
  await assert.rejects(run(mail.glassix, 'send_message', { conversationId: 7, department: 'Support', whatsAppTemplate: ORDER }), (error: UserError) => error.code === 'not_whatsapp' && /is on Mail, so nothing was sent/.test(error.message));
  assert.deepEqual(sent(mail.state.requests), ['GET tickets/get/7']);
});

const changes = (requests: HttpRequest[]) => requests.filter((request) => request.method !== 'GET');

test('a template that the channel did not send says the likely reason', async () => {
  const { glassix } = world('WhatsApp', (request) => (pathOf(request) === 'tickets/send/7' ? { status: 200, body: { status: 'Failed', text: ORDER_TEXT } } : undefined));

  await assert.rejects(run(glassix, 'send_message', { conversationId: 7, department: 'Support', whatsAppTemplate: ORDER }), (error: UserError) => error.code === 'not_sent' && /not one of the account of the number/.test(error.message));
});

test('a template goes to a number without a conversation, on WhatsApp only', async () => {
  const { glassix, state } = world();
  const message = { channel: 'WhatsApp', from: '15555550100', to: '15555550123', department: 'Sales', whatsAppTemplate: ORDER };

  await assert.rejects(run(glassix, 'send_message_without_conversation', { ...message, channel: 'SMS' }), /WhatsApp template goes on WhatsApp only/);
  await assert.rejects(run(glassix, 'send_message_without_conversation', { ...message, text: 'Hello' }), /sent alone/);
  await assert.rejects(run(glassix, 'send_message_without_conversation', { ...message, whatsAppTemplate: undefined }), /Give the text, or a WhatsApp template/);
  assert.equal(state.requests.length, 0);

  const result = await run(glassix, 'send_message_without_conversation', message);

  assert.deepEqual(result, { done: 'Glassix accepted the message. That is not a delivery: whether it reached the phone is not known here.', department: 'Sales', to: '15555550123', from: '15555550100', status: 'Pending', template: 'order_ready (en_US)', text: ORDER_TEXT });
  assert.deepEqual(changes(state.requests).map((request) => request.body), [{ protocolType: 'WhatsApp', from: '15555550100', to: '15555550123', text: ORDER_TEXT }]);
  await assert.rejects(run(glassix, 'send_message_without_conversation', message), (error: UserError) => error.code === 'sent_twice');
  await assert.rejects(run(glassix, 'send_message_without_conversation', { ...message, whatsAppTemplate: { ...ORDER, name: 'order_gone' } }), (error: UserError) => error.code === 'no_such_template');
  assert.equal(changes(state.requests).length, 1);
});

test('the list of templates in one department is not read for another', async () => {
  const { glassix, state } = world();
  await run(glassix, 'list_whatsapp_templates', { whatsappBusinessAccountId: ACCOUNT, department: 'Sales' });
  await run(glassix, 'list_whatsapp_templates', { whatsappBusinessAccountId: ACCOUNT, department: 'Support' });

  assert.deepEqual(state.requests.map((request) => request.bearer), ['token-1111-1', 'token-2222-2']);
});

test('the blanks of a value go out as the answer shows them', async () => {
  const { glassix, state } = world();

  const result = await run(glassix, 'send_message', { conversationId: 7, department: 'Support', whatsAppTemplate: { ...ORDER, parameters: ['  Dana  ', 'A  B', 'the   shop '] } });

  assert.equal(result.text, 'Hi Dana, your order A B is ready.\nPick it up at the shop.');
  assert.equal((state.requests.at(-1)!.body as { text: string }).text, result.text);
});

test('a template name that is a slip away from one names the close ones with their languages', async () => {
  const { glassix, state } = world();
  const send = (name: string) => run(glassix, 'send_message', { conversationId: 7, department: 'Support', whatsAppTemplate: { ...ORDER, name } }).then(() => '', (error: UserError) => error.message);

  assert.match(await send('ORDER_READY'), /has no template "ORDER_READY" in en_US, so nothing was sent\. Close names, each with its languages: "order_ready" \(en_US, he\)/);
  assert.match(await send('order_redy'), /Close names, each with its languages: "order_ready" \(en_US, he\).*A template's name is given exactly as it is written there\. list_whatsapp_templates shows/);
  assert.ok(!(await send('nothing_like_it')).includes('Close names'));
  assert.deepEqual(state.requests.filter((request) => request.method !== 'GET'), []);
});
