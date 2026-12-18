// Moving a conversation to another department of the signed-in user. Glassix does not move it: it makes a copy in the other department, with a new id,
// gives the copy to an available agent there, and closes the old conversation.
import { z } from 'zod';
import { UserError } from './config.js';
import { conversationOf, type Json, plainText } from './format.js';
import { type Glassix, MAX_CONVERSATION_BYTES, type Place } from './glassix.js';
import { FIELDS_MAX_AGE_MS, list, object, remember, TAGS_MAX_AGE_MS } from './tools.js';
import { BY_REQUEST, change, closedRefusal, conversationId, done, itsDepartment, quoted, type WriteTool, writeTool } from './writes.js';

// Glassix answers a move to the department the conversation is in as "already there" before it looks for the conversation. So that case is never sent:
// the conversation is read there instead, and this carries it out of the change.
class AlreadyThere extends Error {}

const FIELD_NUMBERS = [2, 3, 4, 5, 6, 7, 8, 9, 10];
const MAX_SUMMARY_LENGTH = 2_000;
// The greeting is looked for among what the new conversation got since the move began, with room for two clocks that do not agree.
const CLOCK_MARGIN_MS = 60_000;

const summaryOf = (ticket: Json | undefined): string => (typeof object(ticket?.ticketSummary).value === 'string' ? (object(ticket?.ticketSummary).value as string).trim() : '');

// Glassix copies the fields, the notes and the messages of a moved conversation, and not its summary. So it is written again in the new conversation, as it was.
async function summaryNote(glassix: Glassix, to: Place, newId: number, before: Json, after: Json | undefined): Promise<string | undefined> {
  const summary = summaryOf(before);
  if (!summary || (after && summaryOf(after))) {
    return undefined;
  }

  const byHand = 'Glassix does not copy the summary to the new conversation, and the old conversation still has it: write it there with set_summary, if the user wants it.';
  if (!after) {
    return byHand;
  }

  try {
    await glassix.change(to, { method: 'POST', path: `tickets/setsummary/${newId}`, body: { summary: summary.slice(0, MAX_SUMMARY_LENGTH) } });

    return 'Glassix does not copy the summary, so the connector wrote it again in the new conversation, as it was.';
  } catch (error) {
    if (!(error instanceof UserError)) {
      throw error;
    }

    return byHand;
  }
}

// When a snoozed conversation was to open again, as the old conversation's last snooze says it: in the old department's own time.
function snoozedUntil(before: Json): string {
  for (const transaction of list(before.transactions).map(object).reverse()) {
    if (transaction.type === 'TicketSnoozed' && typeof transaction.text === 'string') {
      try {
        const { awakeOn } = object(JSON.parse(transaction.text));

        return typeof awakeOn === 'string' ? plainText(awakeOn, 40) : '';
      } catch {
        return '';
      }
    }
  }

  return '';
}

// Whether the new department greeted the customer: its greeting is a message of its own kind, newer than the move.
const wasGreeted = (after: Json, since: number): boolean => list(after.transactions).map(object)
  .some((transaction) => transaction.type === 'IntroductionMessage' && Date.parse(String(transaction.dateTime ?? '')) >= since - CLOCK_MARGIN_MS);

// What a department calls each of its numbered fields, and which are turned off. Nothing when the list cannot be read: it only adds to the answer.
async function fieldsOf(glassix: Glassix, department: Place): Promise<Map<string, { title: string; isOff: boolean }> | undefined> {
  try {
    const { fields: listed } = object(await glassix.listed(department, 'tickets/fields', FIELDS_MAX_AGE_MS));
    if (!Array.isArray(listed)) {
      return undefined;
    }

    const fields = listed.map(object);

    return new Map(fields.filter((field) => typeof field.key === 'string').map((field) => [(field.key as string).toLowerCase(), {
      title: typeof field.title === 'string' ? plainText(field.title, 100) : '',
      isOff: field.isEnabled === false,
    }]));
  } catch {
    return undefined;
  }
}

async function tagsOf(glassix: Glassix, department: Place): Promise<string[] | undefined> {
  try {
    const tags = await glassix.listed(department, 'tenants/gettags', TAGS_MAX_AGE_MS);

    return !Array.isArray(tags) ? undefined : tags.map(object).map((tag) => tag.name).filter((name): name is string => typeof name === 'string');
  } catch {
    return undefined;
  }
}

// What the move changed besides the department, read from the conversation before and after. Every note is about the conversation itself, never its texts.
async function differences(glassix: Glassix, from: Place, to: Place, before: Json, after: Json | undefined): Promise<string[]> {
  const notes: string[] = [];
  const was = conversationOf(before, from.label);
  const now = after ? conversationOf(after, to.label) : undefined;
  if (now) {
    if (now.owner !== was.owner) {
      notes.push(now.owner === 'unassigned'
        ? `The owner was ${was.owner === 'unassigned' ? 'nobody' : was.owner}; in the new department the conversation has no owner and waits in the queue.`
        : `The owner was ${was.owner === 'unassigned' ? 'nobody' : was.owner}; Glassix gave the new conversation to ${now.owner}, an agent available in the new department.`);
    }

    if (now.state !== was.state) {
      notes.push(`The state was ${was.state}; the new conversation is ${now.state}.`);
    }
  }

  // Glassix keeps only the tags that the new department lists, and drops the others without a word.
  const tagsIn = (ticket: Json): string[] => list(ticket.tags).filter((tag): tag is string => typeof tag === 'string');
  const tags = tagsIn(before);
  if (tags.length > 0) {
    const arrived = after ? tagsIn(after) : await tagsOf(glassix, to);
    const lost = arrived ? tags.filter((tag) => !arrived.some((each) => each.toLowerCase() === tag.toLowerCase())) : [];
    if (lost.length > 0) {
      notes.push(`${lost.length === 1 ? 'The tag' : 'The tags'} ${quoted(lost.slice(0, 20))} did not arrive: the new department does not list ${lost.length === 1 ? 'it' : 'them'}, and Glassix carries over only tags that it lists. The old conversation still shows ${lost.length === 1 ? 'it' : 'them'}. Tell the user; a note in the new conversation can say what the ${lost.length === 1 ? 'tag was' : 'tags were'}.`);
    } else if (!arrived) {
      notes.push('Glassix carries over only the tags that the new department lists: read the new conversation to see which arrived.');
    }
  }

  // A numbered field keeps its text under its number, and each department says what its numbers mean.
  const filled = FIELD_NUMBERS.map((number) => `field${number}`).filter((field) => typeof (after ?? before)[field] === 'string' && ((after ?? before)[field] as string).trim() !== '');
  if (filled.length > 0) {
    const [old, next] = await Promise.all([fieldsOf(glassix, from), fieldsOf(glassix, to)]);
    for (const field of filled) {
      const there = next?.get(field);
      const here = old?.get(field);
      if (there?.isOff) {
        notes.push(`${field} kept its text, but the new department has turned ${field} off, so its agents do not see it.`);
      } else if (here && there && here.title.toLowerCase() !== there.title.toLowerCase()) {
        const named = (title: string, department: Place): string => (title ? `in ${department.label} it is "${title}"` : `in ${department.label} it has no name`);
        notes.push(`${field} kept its text under its number: ${named(here.title, from)}, ${named(there.title, to)}.`);
      }
    }

    if (!old || !next) {
      notes.push(`The numbered fields kept their texts under their numbers (${filled.join(', ')}). What each number means is set per department: list_fields shows it.`);
    }
  }

  return notes;
}

export const MOVE_TOOLS: WriteTool[] = [
  writeTool({
    name: 'move_conversation',
    title: 'Move conversation to another department',
    description:
      'Move a Glassix conversation to another of the signed-in user\'s departments, in the same company. Glassix makes a new conversation there, with a NEW id, holding the messages, notes, files, customers and fields, and closes the old one, which stays in the old department and shows where it went (movedTo). The connector writes the summary again in the new one. '
      + 'The new conversation is given to an agent who is available in the new department, not to its current owner, or waits there in the queue with no owner; a department that does not queue makes Glassix refuse the move when nobody is available. '
      + 'The new department may send the customer its greeting, whose text cannot be seen before: tell the user so before the move, since a customer who already got an answer is then greeted again. The answer says whether it was sent. '
      + 'Only the tags that the new department lists arrive, and the answer names the ones that did not. Numbered fields are copied as they are, though the new department may use the field numbers for other things. A snoozed conversation arrives snoozed, and Glassix does not show when the new one opens again. A closed conversation cannot be moved. Use the new id for anything after the move.' + BY_REQUEST,
    destructive: true,
    input: {
      conversationId,
      toDepartment: z.string().max(150).refine((value) => value.trim() !== '', 'Give the department to move the conversation to.').describe('The department to move it to, by name or id as who_am_i shows it. It must be one of the user\'s own departments.'),
      department: itsDepartment,
    },
    async run(glassix, { toDepartment, ...conversation }) {
      const id = conversation.conversationId;
      const [to] = await glassix.departments(toDepartment).catch((error: unknown) => {
        throw error instanceof UserError ? new UserError(`${error.message} A conversation is moved only to a department the user is in. Nothing was changed.`, error.code) : error;
      }) as [Place];
      let before: Json = {};
      let from: Place | undefined;
      const started = Date.now();

      const moved = await change(glassix, conversation, 'PUT', 'setdepartment', {
        body: { departmentId: to.id },
        // The new department's greeting may go to the customer, so the move counts as a message.
        reachesCustomer: true,
        prepare: async (its, current) => {
          from = its;
          before = await current();
          if (its.id === to.id) {
            throw new AlreadyThere();
          }

          if (before.state === 'Closed') {
            throw new UserError(closedRefusal(id, before).replace('Set it to Open first', 'A closed conversation cannot be moved. Set it to Open first'), 'closed');
          }

          return {};
        },
      }).catch((error: unknown) => {
        if (error instanceof AlreadyThere) {
          return undefined;
        }

        // Glassix moves a conversation only within one company. Its refusal lists the ids of the company's other departments, which are not passed on.
        if (error instanceof UserError && error.code === 'bad_request' && /does not belong to company/i.test(error.message)) {
          throw new UserError(`${to.label} is not in the same company as ${from?.label ?? 'the conversation\'s department'}, and Glassix moves a conversation only between departments of one company, so nothing was changed. The departments of a company are the ones its Glassix account manages together. What can be done instead: open a new conversation with the customer in ${to.label} with create_conversation, which does not carry the messages over, and say in a note here where it went.`, 'other_company');
        }

        // Glassix gives the conversation to an agent of the new department, and refuses the move when it finds none.
        if (error instanceof UserError && error.code === 'bad_request' && /no avail\w* user/i.test(error.message)) {
          throw new UserError(`No agent is available in ${to.label} now, and that department does not keep conversations in a queue, so Glassix refused the move and nothing was changed. Try again when an agent there is online.`, 'none_available');
        }

        throw error;
      });
      if (!moved) {
        return done(`The conversation is already in ${to.label}. Nothing was changed.`, id, to);
      }

      from = moved.department;
      // The documentation names the new id ticketId; the API sends nextTicketId.
      const { nextTicketId, ticketId } = object(moved.value);
      const newId = [nextTicketId, ticketId].find((value): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0);
      if (newId === undefined) {
        throw new UserError(`Glassix accepted the move of conversation ${id} to ${to.label}, but did not say the id of the new conversation. Find it with search_conversations in ${to.label} before trying again: the old conversation is closed.`, 'unexpected');
      }

      // Where both conversations are now: the old one stays, closed, where it was.
      glassix.remember(`conversation ${newId}`, to);
      const notes: string[] = [];
      let after: Json | undefined;
      try {
        const read = object(await glassix.call(to, { method: 'GET', path: `tickets/get/${newId}`, maxAnswerBytes: MAX_CONVERSATION_BYTES }));
        if (read.id === newId) {
          after = read;
          remember(glassix, read, to);
        }
      } catch (error) {
        notes.push(`The new conversation could not be read just now${error instanceof UserError ? `: ${error.message.replace(/[.\s]*$/, '')}` : ''}. Read it with get_conversation to see its owner.`);
      }

      notes.push(...await differences(glassix, from, to, before, after));
      const summary = await summaryNote(glassix, to, newId, before, after);
      if (summary) {
        notes.push(summary);
      }

      if (before.state === 'Snoozed') {
        const until = snoozedUntil(before);
        notes.push(`The conversation was snoozed${until ? ` until ${until}, in the time of ${from.label}` : ''}. The new one is snoozed too, but Glassix does not show when it opens again: read it after that time to see that it did. Setting the new one to Open may be answered with an error by Glassix although it opens: read the conversation before trying again.`);
      }

      notes.push(`Conversation ${id} in ${from.label} was closed by the move, and shows where it went.`);
      notes.push(after && wasGreeted(after, started)
        ? `Glassix sent the customer the greeting of ${to.label}: the new conversation shows its text.`
        : `No greeting of ${to.label} shows in the new conversation${after ? ' yet' : ''}. Glassix may still send one: read the new conversation to see.`);

      return JSON.stringify({
        done: `Conversation moved from ${from.label} to ${to.label}. It has a new id there: ${newId}. Use ${newId} from now on.`,
        conversationId: newId,
        department: to.label,
        from: { conversationId: id, department: from.label, state: 'Closed' },
        notes,
        ...(after ? { conversation: conversationOf(after, to.label) } : {}),
      });
    },
  }),
];
