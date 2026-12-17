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

const OK: Answer = { status: 200, body: null };
const NOT_HERE: Answer = { status: 404, body: { message: 'Ticket was not found' } };
const USER = '7a10856d-6d27-4a2a-a8e9-641d26566dab';
const ticket = (id: number) => ({ id, field1: `Subject ${id}`, state: 'Open', owner: { id: USER, UserName: 'dana@acme.example' }, participants: [{ type: 'Client', name: 'Customer', identifier: '15555550123', protocolType: 'WhatsApp' }] });

// Runs a tool the way the MCP server does: the arguments are checked against the tool's input first.
async function run(glassix: Glassix, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const tool = [...READ_TOOLS, ...WRITE_TOOLS].find((each) => each.name === name)!;

  return JSON.parse(await tool.run(glassix, z.object(tool.input).strict().parse(args)));
}

const pathOf = (request: HttpRequest) => request.path.replace('/api/v1.2/', '').split('?')[0]!;
const queryOf = (request: HttpRequest) => Object.fromEntries(new URLSearchParams(request.path.split('?')[1] ?? ''));
const isRead = (request: HttpRequest) => pathOf(request).startsWith('tickets/get/');
const sent = (requests: HttpRequest[]) => requests.map((request) => `${request.method} ${pathOf(request)}`);

// Two departments, with conversation 7 in Support. A change is answered by "answerOf".
function world(answerOf: (request: HttpRequest) => Answer = () => OK) {
  return fake([SALES, SUPPORT], (request, department) => (isRead(request) ? (department.id === SUPPORT.id ? { status: 200, body: ticket(7) } : NOT_HERE) : answerOf(request)));
}

test('every write tool says that it changes something, and which ones only add', () => {
  assert.deepEqual(WRITE_TOOLS.map((tool) => [tool.name, tool.destructive]), [
    ['send_message', true], ['add_note', false], ['create_conversation', true], ['set_conversation_state', true], ['assign_conversation', true], ['add_tags', false],
    ['remove_tag', true], ['set_fields', true], ['set_summary', true], ['set_my_status', true], ['send_message_without_conversation', true],
  ]);
  for (const tool of WRITE_TOOLS) {
    assert.ok(tool.title && tool.description.includes('only when the user asked'), tool.name);
    // No tool takes an address, a workspace or a host.
    assert.deepEqual(Object.keys(tool.input).filter((field) => /url|host|workspace|domain|path|address/i.test(field)), [], tool.name);
  }

  assert.equal(new Set([...READ_TOOLS, ...WRITE_TOOLS].map((tool) => tool.name)).size, READ_TOOLS.length + WRITE_TOOLS.length);
});

test('a message goes once to the department the conversation was seen in', async () => {
  const { glassix, state } = fake([SALES, SUPPORT], (request, department) => {
    if (pathOf(request) === 'tickets/inbox') {
      return { status: 200, body: { tickets: department.id === SUPPORT.id ? [ticket(7)] : [], hasMore: false } };
    }

    return { status: 200, body: { guidTransactionId: 'a', dateTime: '2026-12-03T10:00:00Z', status: 'Pending', text: 'Hello' } };
  });
  await run(glassix, 'my_inbox');
  state.requests.length = 0;

  const result = await run(glassix, 'send_message', { conversationId: 7, text: 'Hello' });

  assert.deepEqual(result, { done: 'Message sent.', conversationId: 7, department: 'Support', status: 'Pending', at: '2026-12-03T10:00:00Z' });
  assert.deepEqual(state.requests.map((request) => [request.method, request.path, request.body, request.bearer]), [['POST', '/api/v1.2/tickets/send/7', { text: 'Hello' }, 'token-2222-2']]);
});

test('a conversation that was not seen before is looked up first, and the change goes only to its department', async () => {
  const { glassix, state } = world();

  const result = await run(glassix, 'add_note', { conversationId: 7, text: 'Called the customer.' });

  assert.deepEqual(result, { done: 'Note added.', conversationId: 7, department: 'Support' });
  assert.deepEqual(sent(state.requests).sort(), ['GET tickets/get/7', 'GET tickets/get/7', 'POST tickets/addnote/7']);
  assert.deepEqual(state.requests.filter((request) => request.method === 'POST').map((request) => [request.bearer, request.body]), [['token-2222-2', { text: 'Called the customer.' }]]);

  // Now it is known, so the next change needs no reading.
  state.requests.length = 0;
  await run(glassix, 'add_note', { conversationId: 7, text: 'Again.' });
  assert.deepEqual(sent(state.requests), ['POST tickets/addnote/7']);
});

test('a named department, or a user\'s only department, gets the change with no reading', async () => {
  const two = world();
  await run(two.glassix, 'set_summary', { conversationId: 7, summary: 'Refund agreed.', department: 'support' });
  assert.deepEqual(two.state.requests.map((request) => [request.method, pathOf(request), request.body, request.bearer]), [['POST', 'tickets/setsummary/7', { summary: 'Refund agreed.' }, 'token-2222-1']]);
  // The change was made there, so the next one finds the department by itself.
  await run(two.glassix, 'add_note', { conversationId: 7, text: 'Told the customer.' });
  assert.deepEqual(sent(two.state.requests), ['POST tickets/setsummary/7', 'POST tickets/addnote/7']);

  const one = fake([SALES], () => OK);
  await run(one.glassix, 'set_summary', { conversationId: 7, summary: 'Refund agreed.' });
  assert.deepEqual(sent(one.state.requests), ['POST tickets/setsummary/7']);
});

test('a change that Glassix refuses for a conversation that is not in the department says so plainly', async () => {
  // Glassix refuses such a change in several ways. Sending answers 400 with no reason, and setting the state answers 500.
  for (const [refusal, outcome] of [[{ status: 400, body: { message: '' } }, 'Nothing was changed.'], [{ status: 500, body: null }, 'Glassix answered the change with an error, so check before trying again.']] as const) {
    const { glassix, state } = world(() => refusal);

    await assert.rejects(run(glassix, 'send_message', { conversationId: 7, text: 'Hello', department: 'Sales' }), (error: UserError) => error.code === 'missing' && error.message === `No conversation 7 was found in the department Sales. ${outcome}`);
    assert.deepEqual(sent(state.requests), ['POST tickets/send/7', 'GET tickets/get/7']);
  }
});

test('naming the wrong department does not make the connector forget the right one', async () => {
  const { glassix, state } = world((request) => (request.bearer?.startsWith('token-2222') ? OK : { status: 400, body: { message: '' } }));
  await run(glassix, 'add_note', { conversationId: 7, text: 'First.' });
  await assert.rejects(run(glassix, 'add_note', { conversationId: 7, text: 'Second.', department: 'Sales' }), /was found in the department Sales/);
  state.requests.length = 0;

  await run(glassix, 'add_note', { conversationId: 7, text: 'Third.' });

  assert.deepEqual(state.requests.map((request) => [request.method, pathOf(request), request.bearer]), [['POST', 'tickets/addnote/7', 'token-2222-2']]);
});

test('a conversation that moved to another department is looked up again on the next try', async () => {
  let home = SUPPORT.id;
  const { glassix, state } = fake([SALES, SUPPORT], (request, department) => (department.id === home ? (isRead(request) ? { status: 200, body: ticket(7) } : OK) : isRead(request) ? NOT_HERE : { status: 400, body: { message: 'Looks like the ticket #7 doesn\'t belong to tenant 5' } }));
  await run(glassix, 'add_note', { conversationId: 7, text: 'First.' });
  home = SALES.id;

  await assert.rejects(run(glassix, 'add_note', { conversationId: 7, text: 'Second.' }), /No conversation 7 was found in the department Support/);
  state.requests.length = 0;
  assert.equal((await run(glassix, 'add_note', { conversationId: 7, text: 'Second.' })).department, 'Sales');
  assert.deepEqual(state.requests.filter((request) => request.method === 'POST').map((request) => request.bearer), ['token-1111-1']);
});

test('another refusal is passed on as Glassix gave it', async () => {
  const { glassix, state } = world(() => ({ status: 400, body: { message: 'This ticket state is closed. Open the ticket to send any messages.' } }));

  await assert.rejects(run(glassix, 'send_message', { conversationId: 7, text: 'Hello', department: 'Support' }), (error: UserError) => error.code === 'bad_request' && error.message === 'Glassix did not accept the request. Glassix said: This ticket state is closed. Open the ticket to send any messages.');
  assert.equal(state.requests.filter((request) => request.method === 'POST').length, 1);

  const readOnly = world(() => ({ status: 403, body: null }));
  await assert.rejects(run(readOnly.glassix, 'add_tags', { conversationId: 7, tags: ['vip'], department: 'Support' }), (error: UserError) => error.code === 'forbidden');
  // A refusal that names its reason needs no reading.
  assert.deepEqual(sent(readOnly.state.requests), ['POST tickets/addtags/7']);
});

test('a change is never sent twice when its outcome is not known', async () => {
  const failed = world(() => ({ status: 502, body: null }));
  await assert.rejects(run(failed.glassix, 'send_message', { conversationId: 7, text: 'Hello', department: 'Support' }), (error: UserError) => error.message === 'Glassix answered with an error (HTTP 502). It is not known whether Glassix made the change: check before trying again.');

  // What Glassix says with the error is passed on, and cannot take the warning's place.
  const told = world(() => ({ status: 500, body: { message: 'Busy. Try again later.' } }));
  await assert.rejects(run(told.glassix, 'add_note', { conversationId: 7, text: 'Hello', department: 'Support' }), (error: UserError) => error.message === 'Glassix answered with an error (HTTP 500). Glassix said: Busy. Try again later. It is not known whether Glassix made the change: check before trying again.');
  assert.equal(failed.state.requests.filter((request) => request.method === 'POST').length, 1);

  const cut = world(() => {
    throw new UserError('Could not reach acme.glassix.com (ECONNRESET). Check the internet connection and the workspace name.', 'unreachable');
  });
  await assert.rejects(run(cut.glassix, 'send_message', { conversationId: 7, text: 'Hello', department: 'Support' }), (error: UserError) => error.code === 'unreachable' && error.message.endsWith('It is not known whether Glassix made the change: check before trying again.'));
  assert.equal(cut.state.requests.filter((request) => request.method === 'POST').length, 1);
});

test('a change that Glassix refused for an ended access token is sent again with a new one', async () => {
  const { glassix, state } = world();
  await run(glassix, 'add_note', { conversationId: 7, text: 'First.', department: 'Support' });
  state.ended.add('token-2222-1');
  state.requests.length = 0;

  await run(glassix, 'add_note', { conversationId: 7, text: 'Second.', department: 'Support' });

  assert.deepEqual(state.requests.map((request) => request.bearer), ['token-2222-1', 'token-2222-2']);
});

test('an empty text is refused before anything is sent', async () => {
  const { glassix, state } = world();

  for (const [name, args] of [['send_message', { conversationId: 7, text: '  \n' }], ['add_note', { conversationId: 7, text: '' }], ['set_summary', { conversationId: 7, summary: ' ' }], ['send_message', { conversationId: 7, text: 'x'.repeat(4001) }],
    ['send_message', { conversationId: 0, text: 'Hello' }], ['send_message', { conversationId: '7/../../users', text: 'Hello' }]] as const) {
    await assert.rejects(run(glassix, name, args), JSON.stringify(args).slice(0, 80));
  }

  assert.equal(state.requests.length, 0);
});

test('tags are added together and removed one at a time', async () => {
  const { glassix, state } = world((request) => ({ status: 200, body: request.method === 'POST' ? ['vip', 'refund & return'] : ['vip'] }));

  assert.deepEqual(await run(glassix, 'add_tags', { conversationId: 7, tags: ['vip', 'refund & return'], department: 'Support' }), { done: 'Tags added.', conversationId: 7, department: 'Support', tags: ['vip', 'refund & return'] });
  assert.deepEqual(state.requests[0]!.body, ['vip', 'refund & return']);

  assert.deepEqual(await run(glassix, 'remove_tag', { conversationId: 7, tag: 'refund & return', department: 'Support' }), { done: 'Tag removed.', conversationId: 7, department: 'Support', tags: ['vip'] });
  assert.deepEqual([state.requests[1]!.method, state.requests[1]!.path, state.requests[1]!.body], ['DELETE', '/api/v1.2/tickets/removetag/7?tag=refund+%26+return', undefined]);

  await assert.rejects(run(glassix, 'add_tags', { conversationId: 7, tags: [] }));
});

test('only the fields that were given are sent, the subject as field 1', async () => {
  const { glassix, state } = world();

  const result = await run(glassix, 'set_fields', { conversationId: 7, subject: 'Refund', field4: '', department: 'Support' });

  assert.deepEqual(result, { done: 'Fields set.', conversationId: 7, department: 'Support', changed: ['subject', 'field4'] });
  assert.deepEqual([state.requests[0]!.method, pathOf(state.requests[0]!), state.requests[0]!.body], ['PUT', 'tickets/setfields/7', { field1: 'Refund', field4: '' }]);

  await assert.rejects(run(glassix, 'set_fields', { conversationId: 7, department: 'Support' }), /at least one field/);
  await assert.rejects(run(glassix, 'set_fields', { conversationId: 7, field2: 'x'.repeat(121) }));
  await assert.rejects(run(glassix, 'set_fields', { conversationId: 7, field11: 'x' }));
  assert.equal(state.requests.length, 1);
});

test('the state is set with the customer told nothing unless asked, and snoozing needs a time ahead', async () => {
  const { glassix, state } = world(() => ({ status: 200, body: { message: 'Ticket #7 state was changed to: Closed' } }));

  assert.deepEqual(await run(glassix, 'set_conversation_state', { conversationId: 7, state: 'Closed', department: 'Support' }), { done: 'State set to Closed.', conversationId: 7, department: 'Support' });
  assert.deepEqual([state.requests[0]!.method, pathOf(state.requests[0]!), queryOf(state.requests[0]!), state.requests[0]!.body], ['PUT', 'tickets/setstate/7', { nextState: 'Closed', sendTicketStateChangedMessage: 'false' }, undefined]);

  await run(glassix, 'set_conversation_state', { conversationId: 7, state: 'Open', notifyCustomer: true, department: 'Support' });
  assert.deepEqual(queryOf(state.requests[1]!), { nextState: 'Open', sendTicketStateChangedMessage: 'true' });

  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 16);
  const snoozed = await run(glassix, 'set_conversation_state', { conversationId: 7, state: 'Snoozed', snoozeUntil: tomorrow, department: 'Support' });
  assert.equal(snoozed.opensAgain, `${tomorrow}:00.000Z`);
  assert.deepEqual(state.requests[2]!.body, { awakeOnDateTimeUTC: `${tomorrow}:00.000Z` });

  await assert.rejects(run(glassix, 'set_conversation_state', { conversationId: 7, state: 'Snoozed' }), /Give snoozeUntil/);
  await assert.rejects(run(glassix, 'set_conversation_state', { conversationId: 7, state: 'Snoozed', snoozeUntil: '2020-01-01' }), /in the future/);
  await assert.rejects(run(glassix, 'set_conversation_state', { conversationId: 7, state: 'Snoozed', snoozeUntil: '2999-01-01' }), /at most a year ahead/);
  // A day the calendar does not have is refused, not moved into the next month.
  await assert.rejects(run(glassix, 'set_conversation_state', { conversationId: 7, state: 'Snoozed', snoozeUntil: `${new Date().getUTCFullYear() + 1}-02-30` }));
  await assert.rejects(run(glassix, 'set_conversation_state', { conversationId: 7, state: 'Closed', snoozeUntil: tomorrow }), /Snoozed only/);
  await assert.rejects(run(glassix, 'set_conversation_state', { conversationId: 7, state: 'Deleted' }));
  assert.equal(state.requests.length, 3);
});

test('a conversation is given to a user by id or user name, to nobody, or to an available agent', async () => {
  const { glassix, state } = world();
  const assign = (assignee: string, more: Record<string, unknown> = {}) => run(glassix, 'assign_conversation', { conversationId: 7, assignee, department: 'Support', ...more });

  assert.equal((await assign(USER.toUpperCase())).done, `Conversation assigned to ${USER.toUpperCase()}.`);
  await assign('dana@acme.example', { keepCurrentOwner: true });
  assert.equal((await assign('Nobody')).done, 'The conversation has no owner now.');
  await assign('available');

  assert.deepEqual(state.requests.map((request) => [request.method, pathOf(request), queryOf(request), request.body]), [
    ['PUT', 'tickets/setowner/7', { keepCurrentOwnerInConversation: 'false', nextOwnerGuid: USER }, undefined],
    ['PUT', 'tickets/setowner/7', { keepCurrentOwnerInConversation: 'true', nextOwnerUserName: 'dana@acme.example' }, undefined],
    ['PUT', 'tickets/setowner/7', { keepCurrentOwnerInConversation: 'false', nextOwnerGuid: '00000000-0000-0000-0000-000000000000' }, undefined],
    ['PUT', 'tickets/assignavailableuser/7', {}, undefined],
  ]);

  await assert.rejects(assign('the best agent'), /user's id or user name/);
  assert.equal(state.requests.length, 4);
});

test('a conversation that is in no department is reported as such, whatever the change was', async () => {
  const { glassix, state } = fake([SALES, SUPPORT], (request) => (isRead(request) ? NOT_HERE : OK));

  await assert.rejects(run(glassix, 'assign_conversation', { conversationId: 999, assignee: 'available' }), (error: UserError) => error.code === 'missing' && error.message === 'No conversation 999 was found in your departments.');
  assert.deepEqual(sent(state.requests), ['GET tickets/get/999', 'GET tickets/get/999']);
});

test('an answer that does not carry the conversation is not taken for it', async () => {
  // Sales answers the read with nothing, and Support with the conversation.
  const { glassix, state } = fake([SALES, SUPPORT], (request, department) => (isRead(request) ? { status: 200, body: department.id === SUPPORT.id ? ticket(7) : null } : OK));

  assert.equal((await run(glassix, 'add_note', { conversationId: 7, text: 'Hello' })).department, 'Support');
  assert.deepEqual(state.requests.filter((request) => request.method === 'POST').map((request) => request.bearer), ['token-2222-2']);
});

test('when no agent is available the conversation stays as it was, and the answer says so', async () => {
  const { glassix } = world(() => ({ status: 404, body: { message: 'No available user was found' } }));

  await assert.rejects(run(glassix, 'assign_conversation', { conversationId: 7, assignee: 'available', department: 'Support' }), (error: UserError) => error.code === 'none_available' && error.message.startsWith('No other agent is available now'));
  // The same answer for a conversation that is not in the department means that it is not there.
  await assert.rejects(run(glassix, 'assign_conversation', { conversationId: 7, assignee: 'available', department: 'Sales' }), /No conversation 7 was found in the department Sales/);
});

test('a new conversation is made in one named department, with nothing sent to the customer unless asked', async () => {
  const { glassix, state } = fake([SALES, SUPPORT], (request) => ({ status: 200, body: pathOf(request) === 'tickets/create' ? { ...ticket(9), state: 'Open' } : null }));

  await assert.rejects(run(glassix, 'create_conversation', { channel: 'WhatsApp', customer: '15555550123' }), (error: UserError) => error.code === 'department_needed');
  await assert.rejects(run(glassix, 'create_conversation', { channel: 'WhatsApp', customer: 'dana@acme.example', department: 'Sales' }), /phone number/);
  await assert.rejects(run(glassix, 'create_conversation', { channel: 'Mail', customer: '15555550123', department: 'Sales' }), /email address/);
  await assert.rejects(run(glassix, 'create_conversation', { channel: 'Telegram', customer: '15555550123', department: 'Sales' }));
  assert.equal(state.requests.length, 0);

  const result = await run(glassix, 'create_conversation', { channel: 'WhatsApp', customer: ' +15555550123 ', customerName: 'Dana', subject: 'Call back', tags: ['vip'], department: 'Sales' });

  assert.deepEqual([result.done, result.id, result.department, result.owner], ['Conversation created.', 9, 'Sales', 'dana@acme.example']);
  assert.deepEqual([state.requests[0]!.method, pathOf(state.requests[0]!), state.requests[0]!.bearer], ['POST', 'tickets/create', 'token-1111-1']);
  assert.deepEqual(state.requests[0]!.body, {
    field1: 'Call back',
    participants: [{ type: 'Client', protocolType: 'WhatsApp', subProtocolType: 'Undefined', identifier: '15555550123', name: 'Dana' }],
    tags: ['vip'],
    getAvailableUser: false,
    addIntroductionMessage: false,
  });

  // The new conversation's department is known, so writing to it needs no reading.
  await run(glassix, 'send_message', { conversationId: 9, text: 'Hello' });
  assert.deepEqual(sent(state.requests.slice(1)), ['POST tickets/send/9']);

  // An email address is sent as it was given, with its plus sign.
  await run(glassix, 'create_conversation', { channel: 'Mail', customer: '+dana@acme.example', owner: 'available_agent', sendGreeting: true, department: 'Sales' });
  assert.deepEqual(state.requests.at(-1)!.body, { participants: [{ type: 'Client', protocolType: 'Mail', subProtocolType: 'MailTo', identifier: '+dana@acme.example' }], getAvailableUser: true, addIntroductionMessage: true });

  // A number with no country code would reach somebody else.
  await assert.rejects(run(glassix, 'create_conversation', { channel: 'SMS', customer: '0555550123', department: 'Sales' }), /country code/);
});

test('an answer that does not name the new conversation is not taken as one', async () => {
  const { glassix } = fake([SALES], () => ({ status: 200, body: {} }));

  await assert.rejects(run(glassix, 'create_conversation', { channel: 'SMS', customer: '15555550123' }), /did not say which conversation/);
});

test('the status is set in every department, and Do Not Disturb stays as it was unless given', async () => {
  const { glassix, state } = fake([SALES, SUPPORT], (request, department) => (request.method === 'GET' ? { status: 200, body: { status: 'Online', _doNotDisturb: department.id === SUPPORT.id } } : OK));

  const result = await run(glassix, 'set_my_status', { status: 'Break' });

  assert.deepEqual(result, { done: 'Status set to Break.', departments: [{ department: 'Sales', status: 'Break' }, { department: 'Support', status: 'Break', doNotDisturb: true }] });
  assert.deepEqual(state.requests.filter((request) => request.method === 'PUT').map((request) => [pathOf(request), request.bearer, request.body]).sort(), [
    ['users/setstatus', 'token-1111-1', { nextStatus: 'Break', doNotDisturb: false }],
    ['users/setstatus', 'token-2222-2', { nextStatus: 'Break', doNotDisturb: true }],
  ]);

  state.requests.length = 0;
  await run(glassix, 'set_my_status', { status: 'Online', doNotDisturb: false, department: 'Support' });
  assert.deepEqual(state.requests.map((request) => [request.method, pathOf(request), request.body]), [['PUT', 'users/setstatus', { nextStatus: 'Online', doNotDisturb: false }]]);

  await assert.rejects(run(glassix, 'set_my_status', { status: 'Lunch' }));
});

test('a department where the status could not be set is named beside the others', async () => {
  const { glassix } = fake([SALES, SUPPORT], (request, department) => (request.method === 'PUT' && department.id === SALES.id ? { status: 400, body: { message: 'The specified break is not enabled in this department' } } : OK));

  const result = await run(glassix, 'set_my_status', { status: 'Break3', doNotDisturb: true });

  assert.equal(result.done, 'Status set to Break3 in 1 of 2 departments.');
  assert.deepEqual(result.departments, [{ department: 'Support', status: 'Break3', doNotDisturb: true }]);
  assert.deepEqual(result.notes, ['Sales: Glassix did not accept the request. Glassix said: The specified break is not enabled in this department']);
});

test('when no department confirms the status, each one is named with its own answer', async () => {
  const { glassix } = fake([SALES, SUPPORT], (_, department) => (department.id === SALES.id ? { status: 400, body: { message: 'The specified break is not enabled in this department' } } : { status: 502, body: null }));

  await assert.rejects(run(glassix, 'set_my_status', { status: 'Break3', doNotDisturb: false }), (error: UserError) =>
    error.message === 'Glassix did not confirm the new status. Sales: Glassix did not accept the request. Glassix said: The specified break is not enabled in this department Support: Glassix answered with an error (HTTP 502). It is not known whether Glassix made the change: check before trying again.');
});

test('the status is not set when Glassix does not say whether Do Not Disturb is on', async () => {
  // Sending the status without it would turn Do Not Disturb off.
  const { glassix, state } = fake([SALES], () => ({ status: 200, body: null }));

  await assert.rejects(run(glassix, 'set_my_status', { status: 'Online' }), /did not say whether Do Not Disturb is on/);
  assert.deepEqual(sent(state.requests), ['GET users/getstatus']);
});

test('a message without a conversation goes to one number, and the answer says it was accepted, not delivered', async () => {
  const { glassix, state } = fake([SALES, SUPPORT], () => ({ status: 200, body: { id: 'x', status: 'Sent', providerMessageId: 'abc', to: '15555550123' } }));
  const message = { channel: 'SMS', from: '+15555550100', to: '+15555550123', text: 'Your order is ready.' };

  await assert.rejects(run(glassix, 'send_message_without_conversation', message), (error: UserError) => error.code === 'department_needed');
  await assert.rejects(run(glassix, 'send_message_without_conversation', { ...message, to: '15555550123, 15555550124', department: 'Sales' }));
  await assert.rejects(run(glassix, 'send_message_without_conversation', { ...message, channel: 'Mail', department: 'Sales' }));
  assert.equal(state.requests.length, 0);

  const result = await run(glassix, 'send_message_without_conversation', { ...message, department: 'Sales' });

  assert.deepEqual(result, { done: 'Glassix accepted the message. That is not a delivery: whether it reached the phone is not known here.', department: 'Sales', status: 'Sent' });
  assert.deepEqual([state.requests[0]!.method, pathOf(state.requests[0]!), state.requests[0]!.body], ['POST', 'protocols/send', { protocolType: 'SMS', from: '15555550100', to: '15555550123', text: 'Your order is ready.' }]);
});

test('a message that the channel did not send is not reported as sent', async () => {
  const { glassix } = world(() => ({ status: 200, body: { status: 'Failed', dateTime: '2026-12-03T10:00:00Z' } }));

  await assert.rejects(run(glassix, 'send_message', { conversationId: 7, text: 'Hello', department: 'Support' }), (error: UserError) => error.code === 'not_sent' && error.message.includes('its status is Failed'));
});

test('a message that Glassix took with a problem is not reported as accepted', async () => {
  const { glassix } = fake([SALES], () => ({ status: 200, body: { status: 'Failed', errorMessage: 'Invalid number' } }));

  await assert.rejects(run(glassix, 'send_message_without_conversation', { channel: 'SMS', from: 'Acme', to: '15555550123', text: 'Hello' }), (error: UserError) => error.message.endsWith('Glassix said: Invalid number'));
});

test('the sender is a number or a short sender name, and nothing else', async () => {
  const { glassix, state } = fake([SALES], () => ({ status: 200, body: { status: 'Sent' } }));
  const message = { channel: 'SMS', to: '15555550123', text: 'Hello' };

  for (const from of ['Bank\r\nAlert', 'A very long sender name', ' ', '', 'acme.example/x', `Acme${String.fromCodePoint(0x202e)}`]) {
    await assert.rejects(run(glassix, 'send_message_without_conversation', { ...message, from }), JSON.stringify(from));
  }

  await assert.rejects(run(glassix, 'send_message_without_conversation', { ...message, from: 'Acme', to: '0555550123' }), /country code/);
  assert.equal(state.requests.length, 0);

  await run(glassix, 'send_message_without_conversation', { ...message, from: 'Acme 24' });
  assert.equal((state.requests[0]!.body as any).from, 'Acme 24');
});

test('a text that goes into Glassix carries no character that hides or turns text around', async () => {
  const { glassix, state } = world();
  const turned = String.fromCodePoint(0x202e);
  const here = { conversationId: 7, department: 'Support' };

  for (const [name, args] of [
    ['send_message', { ...here, text: `Hello${turned}` }], ['send_message', { ...here, text: `Hello${String.fromCodePoint(0)}` }], ['add_note', { ...here, text: `A${String.fromCodePoint(0x2067)}B` }],
    ['set_fields', { ...here, subject: 'One\nTwo' }], ['set_fields', { ...here, field2: `x${turned}` }], ['add_tags', { ...here, tags: [' '] }], ['add_tags', { ...here, tags: ['vip\r\n'] }], ['remove_tag', { ...here, tag: '\t' }],
    ['create_conversation', { channel: 'SMS', customer: '15555550123', customerName: `Dana${turned}`, department: 'Support' }], ['create_conversation', { channel: 'Mail', customer: `dana${turned}@acme.example`, department: 'Support' }],
    ['assign_conversation', { ...here, assignee: `dana${String.fromCodePoint(0)}@acme.example` }],
  ] as const) {
    await assert.rejects(run(glassix, name, args), `${name} ${JSON.stringify(args)}`);
  }

  assert.equal(state.requests.length, 0);

  // Line breaks belong in a message, and the joiners and direction marks that some scripts need are let through.
  await run(glassix, 'send_message', { ...here, text: `Line one\nLine two ${String.fromCodePoint(0x200d)}${String.fromCodePoint(0x200f)}` });
  await run(glassix, 'set_fields', { ...here, field4: 'One\nTwo' });
  assert.equal(state.requests.length, 2);
});

test('only so many messages go to people in a minute', async () => {
  const { glassix, state } = world(() => ({ status: 200, body: { status: 'Pending' } }));
  const hello = { conversationId: 7, text: 'Hello', department: 'Support' };

  for (let count = 0; count < 9; count++) {
    await run(glassix, 'send_message', hello);
  }

  // A greeting and a message about a change of state reach the customer too.
  await run(glassix, 'set_conversation_state', { conversationId: 7, state: 'Closed', notifyCustomer: true, department: 'Support' });
  state.requests.length = 0;
  await assert.rejects(run(glassix, 'send_message', hello), (error: UserError) => error.code === 'rate_limited' && error.message.includes('at most 10 messages'));
  await assert.rejects(run(glassix, 'send_message_without_conversation', { channel: 'SMS', from: 'Acme', to: '15555550123', text: 'Hello', department: 'Support' }), (error: UserError) => error.code === 'rate_limited');
  await assert.rejects(run(glassix, 'create_conversation', { channel: 'SMS', customer: '15555550123', sendGreeting: true, department: 'Support' }), (error: UserError) => error.code === 'rate_limited');
  assert.equal(state.requests.length, 0);

  // What reaches nobody is not counted.
  await run(glassix, 'add_note', hello);
  await run(glassix, 'create_conversation', { channel: 'SMS', customer: '15555550123', department: 'Support' }).catch(() => undefined);
  assert.deepEqual(sent(state.requests), ['POST tickets/addnote/7', 'POST tickets/create']);

  state.clock += 61_000;
  await run(glassix, 'send_message', hello);
});
