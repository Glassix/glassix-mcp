import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, linkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import { after, test } from 'node:test';
import { z } from 'zod';
import { setting, UserError } from '../src/config.js';
import type { Glassix } from '../src/glassix.js';
import type { HttpRequest } from '../src/http.js';
import { folderOf, formOf, isEveryday, MAX_LOCAL_FILE_BYTES, problemInName, readLocalFile } from '../src/localfiles.js';
import { WRITE_TOOLS } from '../src/writes.js';
import { fake, SALES, SUPPORT } from './fake.js';

type Answer = { status: number; body: unknown };

async function run(glassix: Glassix, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const tool = WRITE_TOOLS.find((each) => each.name === name)!;

  return JSON.parse(await tool.run(glassix, z.object(tool.input).strict().parse(args)));
}

const pathOf = (request: HttpRequest) => request.path.replace('/api/v1.2/', '').split('?')[0]!;
const sent = (requests: HttpRequest[]) => requests.map((request) => `${request.method} ${pathOf(request)}`);

// A folder for files, and beside it a folder the user did not choose.
const root = mkdtempSync(join(tmpdir(), 'glassix-mcp-files-'));
const FOLDER = join(root, 'outbox');
const OUTSIDE = join(root, 'private');
const PDF = Buffer.from('%PDF-1.4\n% a price list\n%%EOF\n');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('picture')]);
const put = (path: string, bytes: Buffer | string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
};
put(join(FOLDER, 'price list.pdf'), PDF);
put(join(FOLDER, 'brochures', 'שלט.png'), PNG);
put(join(FOLDER, 'notes.txt'), 'Opening hours: 9 to 5.\n');
put(join(FOLDER, 'renamed.pdf'), 'MZ this is a program');
put(join(FOLDER, 'binary.txt'), Buffer.from([0x41, 0x00, 0x42]));
put(join(FOLDER, 'empty.pdf'), '');
put(join(FOLDER, 'large.pdf'), Buffer.concat([PDF, Buffer.alloc(MAX_LOCAL_FILE_BYTES)]));
mkdirSync(join(FOLDER, 'folder.pdf'), { recursive: true });
put(join(OUTSIDE, 'secret.pdf'), PDF);
put(join(OUTSIDE, 'keys.txt'), 'secret');
// A junction needs no special right on Windows, and is a link on other systems.
symlinkSync(OUTSIDE, join(FOLDER, 'shortcut'), 'junction');
linkSync(join(OUTSIDE, 'secret.pdf'), join(FOLDER, 'same file.pdf'));
let fileLinks = true;
try {
  symlinkSync(join(OUTSIDE, 'secret.pdf'), join(FOLDER, 'link.pdf'), 'file');
  symlinkSync(join(OUTSIDE, 'keys.txt'), join(FOLDER, 'disguised.pdf'), 'file');
} catch {
  // Windows lets only some users make a link to a file. The junction covers the same way out.
  fileLinks = false;
}

after(() => rmSync(root, { recursive: true, force: true }));

// Conversation 7 is in Support. Glassix stores an upload and attaches what it was given.
function world(folder: string | null = FOLDER, answerOf: (request: HttpRequest) => Answer | undefined = () => undefined) {
  let stored = 0;

  return fake([SALES, SUPPORT], (request) => {
    const given = answerOf(request);
    if (given) {
      return given;
    }

    if (pathOf(request) === 'files/upload') {
      stored += 1;

      return { status: 200, body: [{ originalFileName: 'x', fileIdentifier: `stored-${stored}.bin`, uri: `https://storage.example.com/stored-${stored}?sig=SECRET`, fileThumbnail: '' }] };
    }

    if (pathOf(request) === 'tickets/send/7') {
      const { attachments = [] } = request.body as { attachments?: { originalFileName: string; type: string }[] };

      return { status: 200, body: { status: 'Pending', dateTime: '2026-12-03T10:00:00Z', attachments: attachments.map((each, index) => ({ ...each, fileIdentifier: `stored-${index + 1}.bin`, uri: 'https://storage.example.com/a?sig=SECRET' })) } };
    }

    return { status: 200, body: { id: 7, state: 'Open', primaryProtocolType: 'WhatsApp' } };
  }, folder ?? undefined);
}

const here = { conversationId: 7, department: 'Support', text: 'Here is our price list.' };

test('a file from the computer is uploaded to Glassix and sent as an attachment, and the answer names it without its content', async () => {
  const { glassix, state } = world();

  const result = await run(glassix, 'send_message', { ...here, localFiles: ['price list.pdf', 'brochures/שלט.png', 'price list.pdf'] });

  assert.deepEqual(result, {
    done: 'Message sent.', conversationId: 7, department: 'Support', status: 'Pending', at: '2026-12-03T10:00:00Z',
    attachments: ['price list.pdf, Document', 'שלט.png, Image'],
    fromComputer: [`price list.pdf, ${PDF.length} bytes`, `brochures/שלט.png, ${PNG.length} bytes`],
  });
  assert.deepEqual(sent(state.requests), ['GET tickets/get/7', 'POST files/upload', 'POST files/upload', 'POST tickets/send/7']);
  const [, first, second, message] = state.requests as [HttpRequest, HttpRequest, HttpRequest, HttpRequest];
  assert.match(first.raw!.contentType, /^multipart\/form-data; boundary=glassix-mcp-[0-9a-f]{36}$/);
  const form = first.raw!.bytes.toString('latin1');
  assert.match(form, /Content-Disposition: form-data; name="file"; filename="price list.pdf"; filename\*=UTF-8''price%20list\.pdf\r\nContent-Type: application\/pdf\r\n\r\n%PDF-1\.4/);
  assert.ok(first.raw!.bytes.includes(PDF));
  assert.match(second.raw!.bytes.toString('utf8'), /filename="___.png"; filename\*=UTF-8''%D7%A9%D7%9C%D7%98\.png\r\nContent-Type: image\/png/);
  assert.equal(first.body, undefined);
  assert.deepEqual(message.body, { text: here.text, attachments: [{ type: 'Document', fileIdentifier: 'stored-1.bin', originalFileName: 'price list.pdf' }, { type: 'Image', fileIdentifier: 'stored-2.bin', originalFileName: 'שלט.png' }] });
  // Neither the stored file's address nor its content is in the answer.
  assert.ok(!/storage\.example|SECRET|stored-|PDF-1/.test(JSON.stringify(result)));

  // A text file is sent too. The same text with the same file is a repeat, and is refused before anything is uploaded.
  await run(glassix, 'send_message', { ...here, localFiles: ['notes.txt'] });
  const before = state.requests.length;
  await assert.rejects(run(glassix, 'send_message', { ...here, localFiles: ['notes.txt'] }), (error: UserError) => error.code === 'sent_twice');
  assert.deepEqual(sent(state.requests.slice(before)), ['GET tickets/get/7']);
});

test('reading files is off unless the user named a folder, and the folder cannot be the home folder, a drive or a relative path', async () => {
  for (const folder of [null, '', '  ']) {
    const { glassix, state } = world(folder);

    await assert.rejects(run(glassix, 'send_message', { ...here, localFiles: ['price list.pdf'] }), (error: UserError) => error.code === 'files_off' && /GLASSIX_FILES_FOLDER/.test(error.message));
    assert.equal(state.requests.length, 0);
  }

  // An app that fills settings from a form passes its placeholder when the user left the field empty: that is off too, not a wrong folder.
  await assert.rejects(folderOf(setting({ GLASSIX_FILES_FOLDER: '${user_config.files_folder}' }, 'GLASSIX_FILES_FOLDER')), (error: UserError) => error.code === 'files_off');

  for (const folder of [homedir(), dirname(homedir()), parse(homedir()).root, 'outbox', join(root, 'missing'), join(FOLDER, 'notes.txt')]) {
    await assert.rejects(folderOf(folder), (error: UserError) => error.code === 'files_folder', folder);
  }

  assert.ok((await folderOf(` ${FOLDER} `)).endsWith('outbox'));
});

test('only a plain name inside the folder is taken: no path, no parent, no hidden file, no other kind', async () => {
  const { glassix, state } = world();

  for (const [name, why] of [
    ['../private/secret.pdf', /no "\.\."/], ['brochures/../../private/secret.pdf', /no "\.\."/], ['./price list.pdf', /no "\."/], ['brochures//x.png', /no empty part/],
    [join(OUTSIDE, 'secret.pdf'), /not a full path|hidden|character/], ['C:/Windows/win.ini', /not a full path/], ['/etc/passwd', /not a full path/], ['\\\\server\\share\\a.pdf', /not a full path/], ['brochures\\x.png', /not a full path/],
    ['.env', /hidden/], ['.ssh/id_rsa.txt', /hidden/], ['brochures/.private/x.pdf', /hidden/],
    ['price list.pdf:secret.txt', /character/], ['price list.pdf.', /character/], ['~$Contract.docx', /starts with ~\$/], ['brochures/~$x.pdf', /starts with ~\$/], ['price list.pdf ', /character/], [' price list.pdf', /character/], [`price${String.fromCodePoint(0x202e)}fdp.exe`, /character/], ['CON.txt', /device/], ['nul.pdf', /device/],
    ['run.exe', /Only these kinds/], ['archive.zip', /Only these kinds/], ['page.html', /Only these kinds/], ['no ending', /The name has no ending, such as \.pdf, that says what kind of file it is\. Only these kinds/], ['x'.repeat(256) + '.pdf', /too long/],
  ] as const) {
    assert.match(problemInName(name) ?? '', why, name);
    // The tool refuses it when its input is checked. A name whose only fault is a missing ending is refused where the folder is read, with the files it could be.
    await assert.rejects(run(glassix, 'send_message', { ...here, localFiles: [name] }), /Only these kinds/.test(problemInName(name) ?? '') ? (error: UserError) => error.code === 'local_file' && why.test(error.message) && /Nothing was sent\./.test(error.message) : z.ZodError, name);
  }

  assert.equal(problemInName('brochures/שלט.png'), undefined);
  assert.equal(problemInName('Price List.PDF'), undefined);
  assert.equal(state.requests.length, 0);
});

test('a file is read only when its real place is inside the folder, it is a regular file with one name, and it holds what its name says', async () => {
  const { glassix, state } = world();

  for (const [name, why] of [
    ['shortcut/secret.pdf', /leads out of the folder/],
    ['same file.pdf', /hard link/],
    ...(fileLinks ? [['link.pdf', /leads out of the folder/], ['disguised.pdf', /leads out of the folder/]] as const : []),
    // The name is given back whole, with its folder: only its last part would name a file that the folder may have.
    ['missing.pdf', /has no file "missing\.pdf"/], ['brochures/missing.png', /has no file "brochures\/missing\.png"/],
    ['folder.pdf', /not a regular file/],
    ['empty.pdf', /is empty/],
    ['large.pdf', /is too large: it has 10,485,7\d\d bytes, and a file from the computer can have at most 10 MB \(10,485,760 bytes\)/],
    ['renamed.pdf', /does not hold what its name says: it is not a pdf file/],
    ['binary.txt', /not a txt file/],
  ] as const) {
    await assert.rejects(run(glassix, 'send_message', { ...here, localFiles: [name] }), (error: UserError) => error.code === 'local_file' && why.test(error.message) && error.message.includes('Nothing was sent.'), name);
    await assert.rejects(readLocalFile(await folderOf(FOLDER), name), why, name);
  }

  // One file that cannot be sent stops all of them, before anything is uploaded.
  await assert.rejects(run(glassix, 'send_message', { ...here, localFiles: ['price list.pdf', 'shortcut/secret.pdf'] }), /leads out of the folder/);
  assert.equal(state.requests.length, 0);
  // The file's content is never in a refusal.
  await assert.rejects(run(glassix, 'send_message', { ...here, localFiles: ['renamed.pdf'] }), (error: Error) => !error.message.includes('program'));
});

test('files from the computer go with a text only, and not with links, buttons or a template', async () => {
  const { glassix, state } = world();

  for (const [more, why] of [
    [{ text: undefined }, /Give a text with a file from the computer/],
    [{ files: ['https://files.example.com/a.pdf'] }, /with a text only/],
    [{ buttons: [{ title: 'Yes' }] }, /with a text only/],
    [{ text: undefined, whatsAppTemplate: { whatsappBusinessAccountId: '123', name: 'x', language: 'en' } }, /with a text only/],
    [{ localFiles: [] }, /1/],
    [{ localFiles: ['a.pdf', 'b.pdf', 'c.pdf', 'd.pdf', 'e.pdf', 'f.pdf'] }, /5/],
  ] as const) {
    await assert.rejects(run(glassix, 'send_message', { ...here, localFiles: ['price list.pdf'], ...more }), why, JSON.stringify(more));
  }

  assert.equal(state.requests.length, 0);
});

test('a file that Glassix does not take stops the message, says why, and the same message may be sent again at once', async () => {
  let refuse = true;
  const { glassix, state } = world(FOLDER, (request) => (pathOf(request) === 'files/upload' && refuse ? { status: 400, body: { error: 'File \'price list.pdf\' has an invalid extension', errorKey: 'fileTypeNotPermitted' } } : undefined));

  await assert.rejects(run(glassix, 'send_message', { ...here, localFiles: ['price list.pdf'] }),
    (error: UserError) => error.code === 'bad_request' && error.message === 'Glassix did not take "price list.pdf", so the message was not sent. Glassix said: File \'price list.pdf\' has an invalid extension The workspace decides which kinds of file and what size it takes.');
  assert.deepEqual(sent(state.requests), ['GET tickets/get/7', 'POST files/upload']);

  refuse = false;
  await run(glassix, 'send_message', { ...here, localFiles: ['price list.pdf'] });
  assert.deepEqual(sent(state.requests).slice(2), ['GET tickets/get/7', 'POST files/upload', 'POST tickets/send/7']);
});

test('when a second file is not taken, the answer says the first one stays stored but went to nobody', async () => {
  let uploads = 0;
  const { glassix, state } = world(FOLDER, (request) => (pathOf(request) === 'files/upload' && ++uploads === 2 ? { status: 400, body: { error: 'File is larger than max allowed size' } } : undefined));

  await assert.rejects(run(glassix, 'send_message', { ...here, localFiles: ['price list.pdf', 'notes.txt'] }), /Glassix did not take "notes\.txt", so the message was not sent\. "price list\.pdf" was already uploaded and stays in Glassix's storage, but no customer got it\./);
  assert.ok(!sent(state.requests).includes('POST tickets/send/7'));

  // An upload that ends without a clear answer is said as such, and nothing is sent either.
  const lost = world(FOLDER, (request) => (pathOf(request) === 'files/upload' ? { status: 502, body: null } : undefined));
  await assert.rejects(run(lost.glassix, 'send_message', { ...here, localFiles: ['price list.pdf'] }), (error: UserError) => error.code === 'unexpected' && /did not finish as expected, so the message was not sent/.test(error.message));
  // An answer that does not name a plain stored file is not passed on to the send.
  const odd = world(FOLDER, (request) => (pathOf(request) === 'files/upload' ? { status: 200, body: [{ fileIdentifier: '../../other-tenant/file.pdf' }] } : undefined));
  await assert.rejects(run(odd.glassix, 'send_message', { ...here, localFiles: ['price list.pdf'] }), /did not say where it stored "price list\.pdf"/);
  assert.ok(!sent(odd.state.requests).includes('POST tickets/send/7'));
});

test('no file is uploaded for a message that the limits refuse', async () => {
  const { glassix, state } = world();
  for (let index = 0; index < 10; index++) {
    await run(glassix, 'send_message', { ...here, text: `Message ${index}` });
  }

  const before = state.requests.length;
  await assert.rejects(run(glassix, 'send_message', { ...here, localFiles: ['price list.pdf'] }), (error: UserError) => error.code === 'rate_limited');
  assert.deepEqual(sent(state.requests.slice(before)), ['GET tickets/get/7']);
});

test('no file is uploaded for a conversation that is not in the department or is closed', async () => {
  const { glassix, state } = world(FOLDER, (request) => (request.bearer?.startsWith('token-1111') && pathOf(request) === 'tickets/get/7' ? { status: 404, body: { message: 'Ticket was not found' } } : undefined));

  // An uploaded file cannot be deleted, so the conversation is read first, also when its department is named.
  await assert.rejects(run(glassix, 'send_message', { ...here, department: 'Sales', localFiles: ['price list.pdf'] }), (error: UserError) => error.code === 'missing');
  assert.deepEqual(sent(state.requests), ['GET tickets/get/7']);

  const closed = world(FOLDER, (request) => (pathOf(request) === 'tickets/get/7' ? { status: 200, body: { id: 7, state: 'Closed' } } : undefined));
  await assert.rejects(run(closed.glassix, 'send_message', { ...here, localFiles: ['price list.pdf'] }), (error: UserError) => error.code === 'closed' && /no file was uploaded/.test(error.message));
  assert.deepEqual(sent(closed.state.requests), ['GET tickets/get/7']);
});

test('a name that is not in the folder is answered with the names there that are close to it', async () => {
  const { glassix, state } = world();
  const refused = (name: string) => run(glassix, 'send_message', { ...here, localFiles: [name] }).then(() => '', (error: UserError) => error.message);

  // The same letters with other signs between them, a part of the name, and a folder in front that the folder does not have.
  for (const name of ['pricelist.pdf', 'price-list.pdf', 'price.pdf', 'Desktop/price list.pdf']) {
    assert.equal(await refused(name), `The folder for files has no file "${name}". Nothing was sent. It has "price list.pdf": ask the user whether that is the file they mean.`, name);
  }

  // Inside a folder of the folder, the close names come with that folder.
  assert.match(await refused('brochures/שלט.pdf'), /It has "brochures\/שלט\.png": ask the user/);
  // Nothing close: the user is asked for the name. A file outside the folder is never offered, by any way to it.
  assert.match(await refused('invoice.pdf'), /has no file "invoice\.pdf"\. Nothing was sent\. Ask the user for the file's exact name in that folder\.$/);
  for (const name of ['secret.txt', 'keys.pdf', 'shortcut/keys.pdf', 'shortcut/secret.txt']) {
    assert.ok(!/secret|keys/.test((await refused(name)).split('Nothing was sent.')[1] ?? ''), name);
  }

  assert.equal(state.requests.length, 0);
});

test('a file goes out under the name it has in the folder, and the same file is not sent twice under two names', async () => {
  const { glassix } = world();

  // Where letter case does not tell files apart, a name typed in another case finds the file. The customer gets the file's own name, and the answer says so.
  const typed = await run(glassix, 'send_message', { ...here, localFiles: ['PRICE LIST.PDF'] }).catch((error: UserError) => error);
  if (typed instanceof UserError) {
    assert.match(typed.message, /has no file "PRICE LIST\.PDF"\. Nothing was sent\. It has "price list\.pdf"/);
  } else {
    assert.deepEqual([typed.attachments, typed.fromComputer], [['price list.pdf, Document'], [`price list.pdf, ${PDF.length} bytes`]]);
    assert.match(typed.note, /^"price list\.pdf" went out under the name it has in the folder, which is spelled differently from the name that was asked for\.$/);
  }

  // A second name for a file inside the folder: a folder of the folder under another name.
  symlinkSync(join(FOLDER, 'brochures'), join(FOLDER, 'alias'), 'junction');
  await assert.rejects(run(glassix, 'send_message', { ...here, text: 'Twice.', localFiles: ['brochures/שלט.png', 'alias/שלט.png'] }),
    (error: UserError) => error.code === 'local_file' && error.message === '"brochures/שלט.png" and "alias/שלט.png" are the same file. Nothing was sent. Give each file once.');
});

test('a folder setting that cannot be used says what is wrong with it, without the path', async () => {
  for (const [folder, why] of [
    [homedir(), /names a drive, the home folder or a folder that holds it/], [parse(homedir()).root, /names a drive/], ['outbox', /must be a full path/],
    [join(root, 'missing'), /names a folder that does not exist/], [join(FOLDER, 'notes.txt'), /names a file, not a folder/], [`"${FOLDER}"`, /is written inside quotation marks: write the path without them/],
  ] as const) {
    await assert.rejects(folderOf(folder), (error: UserError) => error.code === 'files_folder' && why.test(error.message) && error.message.endsWith('Nothing was sent.') && !error.message.includes(root) && !error.message.includes(homedir()), folder);
  }

  // Off is said as the export says it: the extension's setting first, and that nothing was sent.
  await assert.rejects(folderOf(undefined), (error: UserError) => error.code === 'files_off' && /the Glassix extension's settings in Claude Desktop, or adds the setting GLASSIX_FILES_FOLDER/.test(error.message) && error.message.endsWith('Nothing was sent.'));
});

test('close names are found for a name without its ending, for a slip of the hand and one folder down, the closest first', async () => {
  const box = join(root, 'office');
  for (const name of ['Contract.pdf', 'Contract Cohen.pdf', 'Contract Cohen v2.pdf', 'Contract Cohen FINAL.pdf', 'Contract Levi.pdf', 'Contract Levi v2.pdf', 'Contract Levi v3.pdf', '~$Contract.docx', 'Old versions/Terms 2024.pdf']) {
    put(join(box, ...name.split('/')), PDF);
  }

  const { glassix, state } = world(box);
  const refused = (name: string) => run(glassix, 'send_message', { ...here, localFiles: [name] }).then(() => '', (error: UserError) => error.message);

  // A name without its ending is how people say a file's name. It is still not a file to send, and the files it could be are offered.
  assert.match(await refused('Contract Cohen'), /^"Contract Cohen": The name has no ending, such as \.pdf, .* Nothing was sent\. It has "Contract Cohen\.pdf", "Contract Cohen v2\.pdf", "Contract\.pdf", "Contract Cohen FINAL\.pdf": ask the user whether one of them is the file they mean\.$/);
  // A letter left out: the file that is one letter away comes before the one whose name is only a part of it.
  assert.match(await refused('Contract Cohn.pdf'), /Nothing was sent\. It has "Contract Cohen\.pdf", "Contract\.pdf": ask the user/);
  // The file is one folder down, and is named with its folder.
  assert.match(await refused('Terms 2024.pdf'), /It has "Old versions\/Terms 2024\.pdf": ask the user whether that is the file they mean\.$/);
  assert.match(await refused('Old versions/Terms 2023.pdf'), /It has "Old versions\/Terms 2024\.pdf"/);
  // More than five: the closest five, and how many more.
  assert.match(await refused('Contract'), /It has "Contract\.pdf", "Contract Levi\.pdf", "Contract Cohen\.pdf", "Contract Levi v2\.pdf", "Contract Levi v3\.pdf", and 2 more with a close name: ask the user whether one of them is the file they mean\.$/);
  // The file that Word keeps while a document is open is never offered.
  for (const name of ['Contract', 'Contract.docx', 'Contract Cohn.pdf']) {
    assert.ok(!(await refused(name)).includes('~$'), name);
  }

  // A name whose last dot is part of the name, and a name with an ending of another kind, get the files they could be.
  put(join(box, 'Report.v2.final.pdf'), PDF);
  put(join(box, 'photo.jpg'), PDF);
  assert.match(await refused('Report.v2.final'), /^"Report\.v2\.final": Only these kinds of file are sent: .* Nothing was sent\. It has "Report\.v2\.final\.pdf": ask the user whether that is the file they mean\.$/);
  assert.match(await refused('photo.heic'), /Only these kinds of file are sent: .* Nothing was sent\. It has "photo\.jpg"/);

  // A file with the name of an export is not sent, whether it is in the folder or not, and is never offered: a folder that once was the export folder still holds the exports.
  const isExport = /^"glassix-acme-7-20261218-093000\.pdf" has the form of the names that export_conversation gives a saved conversation, and the connector sends no file of that name: .* Nothing was sent\.$/;
  assert.match(await refused('glassix-acme-7-20261218-093000.pdf'), isExport);
  put(join(box, 'glassix-acme-7-20261218-093000.pdf'), PDF);
  assert.match(await refused('glassix-acme-7-20261218-093000.pdf'), isExport);
  assert.match(await refused('glassix-acme-7-20261218-093000.html'), /has the form of the names that export_conversation gives/);
  assert.ok(!(await refused('glassix-acme-7-20261218-093000')).includes('It has'));
  assert.ok(!(await refused('acme-7.pdf')).includes('glassix-acme'));
  assert.equal(state.requests.length, 0);
});

test('a file name with brackets or an apostrophe is written so that every reader takes the upload', () => {
  const name = 'Copy (2) of Dana\'s final!.pdf';
  const form = formOf({ name, sentName: name, path: '', kind: 'Document', type: 'application/pdf', bytes: PDF, fingerprint: '' }, 'b').toString('latin1');

  assert.ok(form.includes('filename="Copy (2) of Dana\'s final!.pdf"; filename*=UTF-8\'\'Copy%20%282%29%20of%20Dana%27s%20final%21.pdf\r\n'), form.slice(0, 200));
});

test('a folder where everything is kept, or a setting with a variable in it, is refused in its own words', async () => {
  for (const [folder, why] of [
    ['%USERPROFILE%\\outbox', /holds a variable such as %USERPROFILE%, \$HOME or ~, which is not filled in here/], ['~/outbox', /holds a variable/], ['$HOME/outbox', /holds a variable/], ['C:', /names a drive, not a folder/],
  ] as const) {
    await assert.rejects(folderOf(folder), (error: UserError) => error.code === 'files_folder' && why.test(error.message) && error.message.endsWith('Nothing was sent.'), folder);
  }

  // Desktop, Documents and the like, in the home folder or in a copy of it that a service keeps in step. A folder inside one of them is fine.
  const home = realpathSync(homedir());
  for (const [path, expected] of [
    [join(home, 'Documents'), true], [join(home, 'desktop'), true], [join(home, 'Downloads'), true], [join(home, 'OneDrive - Acme'), true], [join(home, 'OneDrive - Acme', 'Documents'), true], [join(home, 'OneDrive'), true],
    // A team's Dropbox, a Dropbox with the company in brackets, the folders macOS keeps synced copies in, and a synced folder on another drive.
    [join(home, 'Dropbox'), true], [join(home, 'Dana Dropbox'), true], [join(home, 'Dana Dropbox', 'Dana Cohen'), true], [join(home, 'Dana Dropbox', 'Dana Cohen', 'Documents'), true], [join(home, 'Dropbox (Acme)'), true],
    [join(home, 'Library', 'CloudStorage', 'OneDrive-Acme'), true], [join(home, 'Library', 'CloudStorage', 'GoogleDrive-dana@acme.example', 'My Drive'), true], [join(home, 'Library', 'CloudStorage', 'Dropbox', 'Desktop'), true],
    [join(parse(home).root, 'OneDrive - Acme'), true], [join(parse(home).root, 'data', 'Dropbox'), true],
    [join(home, 'Dana Dropbox', 'Dana Cohen', 'Glassix outbox'), false], [join(home, 'Dropbox', 'Glassix outbox'), false], [join(home, 'Library', 'CloudStorage', 'OneDrive-Acme', 'Glassix outbox'), false],
    [join(home, 'toolbox'), false], [join(home, 'Outbox'), false], [join(parse(home).root, 'data', 'outbox'), false],
    [join(home, 'Documents', 'Glassix outbox'), false], [join(home, 'OneDrive - Acme', 'Documents', 'outbox'), false], [join(home, 'work'), false], [home, false], [root, false],
  ] as const) {
    assert.equal(await isEveryday(path), expected, path);
  }
});
