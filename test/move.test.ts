import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { UserError } from '../src/config.js';
import type { Glassix } from '../src/glassix.js';
import type { HttpRequest } from '../src/http.js';
import { MOVE_TOOLS } from '../src/move.js';
import { READ_TOOLS } from '../src/tools.js';
import { WRITE_TOOLS } from '../src/writes.js';
import { fake, SALES, SUPPORT } from './fake.js';

type Answer = { status: number; body: unknown };

const DANA = { id: '7a10856d-6d27-4a2a-a8e9-641d26566dab', UserName: 'dana@acme.example' };
const OMER = { id: '5b2e7c41-0d9a-4f3e-8c6b-2a1d9e8f7c60', UserName: 'omer@acme.example' };
const ticket = (id: number, more: Record<string, unknown> = {}) => ({ id, field1: `Subject ${id}`, state: 'Open', owner: DANA, tags: ['vip'], participants: [{ type: 'Client', name: 'Customer', identifier: '15555550123', protocolType: 'WhatsApp' }], ...more });
const fields = (titles: Record<string, string>, off: string[] = []) => ({ fields: Object.entries(titles).map(([key, title]) => ({ key, title, isEnabled: !off.includes(key) })) });

async function run(glassix: Glassix, args: Record<string, unknown>): Promise<any> {
  const tool = MOVE_TOOLS[0]!;

  return JSON.parse(await tool.run(glassix, z.object(tool.input).strict().parse(args)));
}

const pathOf = (request: HttpRequest) => request.path.replace('/api/v1.2/', '').split('?')[0]!;
const moves = (requests: HttpRequest[]) => requests.filter((request) => request.method === 'PUT');

interface World {
  // Conversation 7, in Support.
  before?: Record<string, unknown>;
  // Conversation 9, the copy in Sales. Null: it cannot be read.
  after?: Record<string, unknown> | null;
  move?: Answer;
  // What Glassix answers when the summary is written in conversation 9.
  summary?: Answer;
  salesTags?: unknown;
  salesFields?: unknown;
  supportFields?: unknown;
}

// Conversation 7 is in Support. A move to Sales makes conversation 9 there.
function world({ before = {}, after = {}, move = { status: 200, body: { nextTicketId: 9 } }, summary = { status: 200, body: null }, salesTags = [{ name: 'VIP' }], salesFields = fields({ field2: 'Order' }), supportFields = fields({ field2: 'Order' }) }: World = {}) {
  return fake([SALES, SUPPORT], (request, department) => {
    const path = pathOf(request);
    const isSales = department.id === SALES.id;
    if (path === 'tickets/get/7') {
      return isSales ? { status: 404, body: { message: 'Ticket was not found' } } : { status: 200, body: ticket(7, before) };
    }

    if (path === 'tickets/get/9') {
      return isSales && after ? { status: 200, body: ticket(9, { owner: OMER, ...after }) } : { status: isSales ? 429 : 404, body: null };
    }

    if (path === 'tenants/gettags') {
      return { status: 200, body: isSales ? salesTags : [{ name: 'vip' }] };
    }

    if (path === 'tickets/fields') {
      return { status: 200, body: isSales ? salesFields : supportFields };
    }

    return path === 'tickets/setdepartment/7' ? move : path === 'tickets/setsummary/9' && isSales ? summary : { status: 404, body: null };
  });
}

test('the move is marked as a change that the user asks for', () => {
  const [tool] = MOVE_TOOLS;
  assert.equal(tool?.name, 'move_conversation');
  assert.equal(tool?.destructive, true);
  assert.ok(tool?.description.includes('only when the user asked') && tool.description.includes('NEW id'));
  assert.equal(new Set([...READ_TOOLS, ...WRITE_TOOLS, ...MOVE_TOOLS].map((each) => each.name)).size, READ_TOOLS.length + WRITE_TOOLS.length + MOVE_TOOLS.length);
});

test('a conversation is moved by its own department, and the answer names the old and the new conversation', async () => {
  const { glassix, state } = world();

  const result = await run(glassix, { conversationId: 7, toDepartment: 'sales' });

  // The move goes once, with Support's token, the department the conversation is in, and names Sales by its id.
  assert.deepEqual(moves(state.requests).map((request) => [request.path, request.bearer, request.body]), [['/api/v1.2/tickets/setdepartment/7', 'token-2222-2', { departmentId: SALES.id }]]);
  assert.equal(result.conversationId, 9);
  assert.equal(result.department, 'Sales');
  assert.deepEqual(result.from, { conversationId: 7, department: 'Support', state: 'Closed' });
  assert.match(result.done, /from Support to Sales\. It has a new id there: 9\. Use 9 from now on\./);
  assert.equal(result.conversation.owner, 'omer@acme.example');
  assert.ok(result.notes.some((note: string) => note === 'The owner was dana@acme.example; Glassix gave the new conversation to omer@acme.example, an agent available in the new department.'));
  assert.deepEqual(result.notes.slice(-2), ['Conversation 7 in Support was closed by the move, and shows where it went.', 'No greeting of Sales shows in the new conversation yet. Glassix may still send one: read the new conversation to see.']);
});

test('after a move the new conversation is read and changed in the new department without naming it', async () => {
  const { glassix, state } = world();
  await run(glassix, { conversationId: 7, toDepartment: 'Sales' });
  state.requests.length = 0;

  const read = READ_TOOLS.find((tool) => tool.name === 'get_conversation')!;
  await read.run(glassix, { conversationId: 9 });

  assert.deepEqual(state.requests.map((request) => [pathOf(request), request.bearer?.slice(0, 10)]), [['tickets/get/9', 'token-1111']]);
});

test('the documented name of the new id is taken too', async () => {
  const { glassix } = world({ move: { status: 200, body: { ticketId: 9 } } });

  assert.equal((await run(glassix, { conversationId: 7, toDepartment: 'Sales' })).conversationId, 9);
});

test('a move whose answer gives no new id says where to look, and is not sent again', async () => {
  const { glassix, state } = world({ move: { status: 200, body: {} } });

  await assert.rejects(run(glassix, { conversationId: 7, toDepartment: 'Sales' }), (error: UserError) => error.code === 'unexpected' && /did not say the id of the new conversation\. Find it with search_conversations in Sales/.test(error.message));
  assert.equal(moves(state.requests).length, 1);
});

test('a move to the department the conversation is in is answered as already so, and nothing is sent', async () => {
  const { glassix, state } = world();

  const result = await run(glassix, { conversationId: 7, toDepartment: 'Support', department: 'Support' });

  assert.deepEqual(result, { done: 'The conversation is already in Support. Nothing was changed.', conversationId: 7, department: 'Support' });
  assert.deepEqual(state.requests.map(pathOf), ['tickets/get/7']);
});

test('a move to its own department of a conversation that is not there is refused as missing', async () => {
  const { glassix, state } = world();

  await assert.rejects(run(glassix, { conversationId: 7, toDepartment: 'Sales', department: 'Sales' }), (error: UserError) => error.code === 'missing' && /No conversation 7 was found in the department Sales/.test(error.message));
  assert.equal(moves(state.requests).length, 0);
});

test('a conversation is moved only to a department of the user, and the department must be given', async () => {
  const { glassix, state } = world();

  await assert.rejects(run(glassix, { conversationId: 7, toDepartment: '0b9e2f4c-1d3a-4c5b-9e8f-7a6b5c4d3e2f' }), (error: UserError) => /no department .* A conversation is moved only to a department the user is in\. Nothing was changed\./.test(error.message));
  await assert.rejects(run(glassix, { conversationId: 7, toDepartment: 'Marketing' }), UserError);
  await assert.rejects(run(glassix, { conversationId: 7, toDepartment: '  ' }), z.ZodError);
  await assert.rejects(run(glassix, { conversationId: 7 }), z.ZodError);
  await assert.rejects(run(glassix, { conversationId: 7, toDepartment: 'Sales', departmentId: SALES.id }), z.ZodError);
  assert.equal(state.requests.length, 0);
});

test('a closed conversation is not moved, and Glassix is not asked', async () => {
  const { glassix, state } = world({ before: { state: 'Closed' } });

  await assert.rejects(run(glassix, { conversationId: 7, toDepartment: 'Sales' }), (error: UserError) => error.code === 'closed' && error.message.startsWith('Conversation 7 is closed, so nothing was changed. A closed conversation cannot be moved.'));
  assert.equal(moves(state.requests).length, 0);
});

test('a refusal of Glassix says that nothing was changed, in words the user can act on', async () => {
  const cases: [Answer, string, RegExp][] = [
    [{ status: 400, body: { errorMessage: 'No availablle user was found', errorCode: 'noAvailableUserFound' } }, 'none_available', /^No agent is available in Sales now, .*nothing was changed\./],
    // The list of the company's other departments in Glassix's words is not passed on.
    [{ status: 400, body: { message: `Department with id '${SALES.id}' does not belong to company 'x'. The following ids are valid: '0bcb084b-28fa-4d2e-9471-03a418a5429c'` } }, 'other_company', /^Sales is not in the same company as Support, .*so nothing was changed\. .*open a new conversation with the customer in Sales with create_conversation/],
    [{ status: 403, body: null }, 'forbidden', /^Glassix refused the request \(HTTP 403\)/],
    [{ status: 400, body: { errorMessage: 'Cannot move ticket to department that has an active participant in the ticket', errorCode: 'TargetTenantHasActiveParticipant' } }, 'bad_request', /^Glassix did not accept the request, so nothing was changed\. Glassix said: Cannot move ticket/],
    [{ status: 500, body: { errorMessage: '', errorCode: '' } }, 'unexpected', /It is not known whether Glassix made the change: check before trying again\.$/],
    [{ status: 429, body: null }, 'rate_limited', /limit of requests/],
  ];
  for (const [answer, code, message] of cases) {
    const { glassix, state } = world({ move: answer });

    await assert.rejects(run(glassix, { conversationId: 7, toDepartment: 'Sales', department: 'Support' }), (error: UserError) => error.code === code && message.test(error.message), code);
    assert.equal(moves(state.requests).length, 1, code);
    assert.ok(!/0bcb084b/.test(JSON.stringify(state.requests.map((request) => request.body))));
  }
});

test('a conversation that Glassix closed meanwhile is named as closed after the refusal', async () => {
  let reads = 0;
  const { glassix } = fake([SALES, SUPPORT], (request) => (pathOf(request) === 'tickets/get/7'
    ? { status: 200, body: ticket(7, { state: ++reads > 1 ? 'Closed' : 'Open' }) }
    : { status: 400, body: { message: 'Ticket with the id 7 is closed', errorCode: 'ticketIsClosed' } }));

  await assert.rejects(run(glassix, { conversationId: 7, toDepartment: 'Sales', department: 'Support' }), (error: UserError) => error.code === 'closed');
});

test('the answer says what the move changed besides the department', async () => {
  const { glassix } = world({
    before: { tags: ['vip', 'Refund'], field2: 'A-1001', field3: 'SAVE10', field5: 'kept' },
    after: { owner: { id: '00000000-0000-0000-0000-000000000000' }, state: 'Pending', tags: ['VIP'], field2: 'A-1001', field3: 'SAVE10', field5: 'kept' },
    salesTags: [{ name: 'VIP' }],
    salesFields: fields({ field2: 'Region', field3: 'Coupon', field5: 'Old' }, ['field5']),
    supportFields: fields({ field2: 'Order number', field3: 'coupon', field5: 'Old' }),
  });

  const { notes } = await run(glassix, { conversationId: 7, toDepartment: 'Sales', department: 'Support' });

  assert.deepEqual(notes.slice(0, -2), [
    'The owner was dana@acme.example; in the new department the conversation has no owner and waits in the queue.',
    'The state was Open; the new conversation is Pending.',
    // Glassix carries over only the tags that the new department lists, in that department's spelling.
    'The tag "Refund" did not arrive: the new department does not list it, and Glassix carries over only tags that it lists. The old conversation still shows it. Tell the user; a note in the new conversation can say what the tag was.',
    'field2 kept its text under its number: in Support it is "Order number", in Sales it is "Region".',
    'field5 kept its text, but the new department has turned field5 off, so its agents do not see it.',
  ]);
});

test('when the lists of the departments cannot be read, the answer says that fields keep their numbers', async () => {
  const { glassix } = world({ after: { field2: 'A-1001' }, salesFields: null, salesTags: null });
  // A list that is not a list says nothing about the department.
  const { notes } = await run(glassix, { conversationId: 7, toDepartment: 'Sales', department: 'Support' });

  assert.ok(notes.every((note: string) => !/does not list/.test(note)));

  const failing = fake([SALES, SUPPORT], (request, department) => {
    const path = pathOf(request);
    if (path === 'tickets/get/7') {
      return { status: 200, body: ticket(7) };
    }

    if (path === 'tickets/get/9') {
      return { status: 200, body: ticket(9, { field2: 'A-1001' }) };
    }

    return path === 'tickets/setdepartment/7' ? { status: 200, body: { nextTicketId: 9 } } : { status: department.id === SALES.id ? 429 : 200, body: null };
  });
  const result = await run(failing.glassix, { conversationId: 7, toDepartment: 'Sales', department: 'Support' });
  assert.ok(result.notes.includes('The numbered fields kept their texts under their numbers (field2). What each number means is set per department: list_fields shows it.'));
});

test('a new conversation that cannot be read yet is still named, and the answer says to read it', async () => {
  const { glassix } = world({ after: null });

  const result = await run(glassix, { conversationId: 7, toDepartment: 'Sales', department: 'Support' });

  assert.equal(result.conversationId, 9);
  assert.equal(result.conversation, undefined);
  assert.match(result.notes[0], /^The new conversation could not be read just now: .*Read it with get_conversation to see its owner\.$/);
});

test('a move counts as a message to a person, since the new department may greet the customer', async () => {
  const { glassix, state } = world();
  for (let count = 0; count < 10; count++) {
    glassix.countMessage();
  }

  await assert.rejects(run(glassix, { conversationId: 7, toDepartment: 'Sales', department: 'Support' }), (error: UserError) => error.code === 'rate_limited');
  assert.equal(moves(state.requests).length, 0);
});

test('a move waits for the changes asked before it on the same conversation', async () => {
  const order: string[] = [];
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const { glassix } = fake([SALES, SUPPORT], async (request) => {
    const path = pathOf(request);
    if (path === 'tickets/get/7') {
      return { status: 200, body: ticket(7) };
    }

    if (path === 'tickets/addnote/7') {
      await held;
    }

    order.push(path);

    return path === 'tickets/setdepartment/7' ? { status: 200, body: { nextTicketId: 9 } } : { status: 200, body: path === 'tickets/get/9' ? ticket(9) : null };
  });
  const note = WRITE_TOOLS.find((tool) => tool.name === 'add_note')!;

  const first = note.run(glassix, { conversationId: 7, text: 'Before the move.', department: 'Support' });
  const second = run(glassix, { conversationId: 7, toDepartment: 'Sales', department: 'Support' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  release();
  await Promise.all([first, second]);

  assert.deepEqual(order.slice(0, 2), ['tickets/addnote/7', 'tickets/setdepartment/7']);
});

test('the summary, which Glassix does not copy, is written again in the new conversation', async () => {
  const before = { ticketSummary: { value: 'Double charge.\nNeeds a Hebrew speaker.' } };
  const { glassix, state } = world({ before });

  const { notes } = await run(glassix, { conversationId: 7, toDepartment: 'Sales', department: 'Support' });

  assert.deepEqual(state.requests.filter((request) => pathOf(request) === 'tickets/setsummary/9').map((request) => [request.method, request.bearer?.slice(0, 10), request.body]), [['POST', 'token-1111', { summary: 'Double charge.\nNeeds a Hebrew speaker.' }]]);
  assert.ok(notes.includes('Glassix does not copy the summary, so the connector wrote it again in the new conversation, as it was.'));

  // A summary that did arrive is left alone, and a conversation with none gets none.
  for (const each of [world({ before, after: before }), world()]) {
    const moved = await run(each.glassix, { conversationId: 7, toDepartment: 'Sales', department: 'Support' });
    assert.equal(each.state.requests.filter((request) => pathOf(request) === 'tickets/setsummary/9').length, 0);
    assert.ok(moved.notes.every((note: string) => !/summary/.test(note)));
  }

  // When it cannot be written, or the new conversation cannot be read, the user is told to write it.
  for (const each of [world({ before, summary: { status: 400, body: { message: 'no' } } }), world({ before, after: null })]) {
    const moved = await run(each.glassix, { conversationId: 7, toDepartment: 'Sales', department: 'Support' });
    assert.ok(moved.notes.some((note: string) => /does not copy the summary to the new conversation, and the old conversation still has it: write it there with set_summary/.test(note)));
  }
});

test('the answer says whether the new department greeted the customer, and what became of a snooze', async () => {
  const greeting = { type: 'IntroductionMessage', dateTime: new Date().toISOString(), text: 'Dear customer, we received your request.' };
  // A greeting that the old conversation got long ago was copied with it, and is not a new one.
  const copied = { ...greeting, dateTime: '2026-01-01T10:00:00Z' };
  const greeted = await run(world({ after: { transactions: [copied, greeting] } }).glassix, { conversationId: 7, toDepartment: 'Sales', department: 'Support' });
  assert.equal(greeted.notes.at(-1), 'Glassix sent the customer the greeting of Sales: the new conversation shows its text.');
  assert.match((await run(world({ after: { transactions: [copied] } }).glassix, { conversationId: 7, toDepartment: 'Sales', department: 'Support' })).notes.at(-1), /^No greeting of Sales shows in the new conversation yet\./);
  assert.match((await run(world({ after: null }).glassix, { conversationId: 7, toDepartment: 'Sales', department: 'Support' })).notes.at(-1), /^No greeting of Sales shows in the new conversation\. Glassix may still send one/);

  const snoozed = { state: 'Snoozed', transactions: [{ type: 'TicketSnoozed', text: '{"byUserName":"dana@acme.example","awakeOn":"19-12-2026 09:00"}' }] };
  const { notes } = await run(world({ before: snoozed, after: { state: 'Snoozed' } }).glassix, { conversationId: 7, toDepartment: 'Sales', department: 'Support' });
  assert.ok(notes.includes('The conversation was snoozed until 19-12-2026 09:00, in the time of Support. The new one is snoozed too, but Glassix does not show when it opens again: read it after that time to see that it did. Setting the new one to Open may be answered with an error by Glassix although it opens: read the conversation before trying again.'));
});

test('a conversation that was already moved is not sent back to be reopened: the answer names where it went', async () => {
  const { glassix, state } = world({ before: { state: 'Closed', movedToTicketId: 9, movedToDepartmentId: SALES.id } });

  await assert.rejects(run(glassix, { conversationId: 7, toDepartment: 'Sales' }), (error: UserError) => error.code === 'closed'
    && error.message === `Conversation 7 was moved to another department, which closed it, so nothing was changed. It goes on there as conversation 9, in the department ${SALES.id}: use that id and that department. Do not set 7 to Open: that would not bring it back, and it would leave two copies.`);
  assert.equal(moves(state.requests).length, 0);
});
