// Files from the user's computer, which send_message uploads to Glassix and sends to a customer.
//
// The threat: a customer's message is read by the assistant, and can ask it to send a private file from the computer to the customer.
// The assistant can be fooled; the user's question before the tool runs can be answered without care. So the design does not rest on either:
// - Nothing is read unless the user named one folder in the app's settings (GLASSIX_FILES_FOLDER). No tool and no text in a conversation can set or change it.
//   The folder is the user's consent: it is meant to hold only files they are willing to send, such as price lists and brochures. It cannot be a drive's root or the home folder.
// - A file is asked for by its name inside that folder, never by a full path. A name with a parent folder, a drive, a hidden part or a character Windows reads in its own way is refused.
// - Only a regular file whose real path, after every link and junction, is inside the folder's real path is read. A file with a second name elsewhere (a hard link) is refused:
//   its other name could be anywhere.
// - Its size and kind are checked before it is read, and what it holds must be what its name says, so that a renamed file of another kind is not sent.
// - Its content goes to Glassix and nowhere else, and never into a text that the model sees: the answer names the file and its size.
import { createHash } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, parse, relative } from 'node:path';
import { UserError } from './config.js';

export const MAX_LOCAL_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_LOCAL_FILES = 5;
const MAX_NAME_LENGTH = 500;
const MAX_PART_LENGTH = 255;

export type Kind = 'Image' | 'Video' | 'Audio' | 'Document';

// The kinds of file a customer is sent, by their ending: what Glassix calls the kind, how the file is announced, and how it starts.
// A text file has no start of its own: it holds no zero byte.
const ZIP = [0x50, 0x4b, 0x03, 0x04];
const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const KINDS: Record<string, { kind: Kind; type: string; starts: (bytes: Buffer) => boolean }> = {
  pdf: { kind: 'Document', type: 'application/pdf', starts: (bytes) => opens(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d]) },
  jpg: { kind: 'Image', type: 'image/jpeg', starts: (bytes) => opens(bytes, [0xff, 0xd8, 0xff]) },
  jpeg: { kind: 'Image', type: 'image/jpeg', starts: (bytes) => opens(bytes, [0xff, 0xd8, 0xff]) },
  png: { kind: 'Image', type: 'image/png', starts: (bytes) => opens(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  gif: { kind: 'Image', type: 'image/gif', starts: (bytes) => opens(bytes, [0x47, 0x49, 0x46, 0x38]) },
  webp: { kind: 'Image', type: 'image/webp', starts: (bytes) => opens(bytes, [0x52, 0x49, 0x46, 0x46]) && bytes.subarray(8, 12).toString('latin1') === 'WEBP' },
  mp4: { kind: 'Video', type: 'video/mp4', starts: (bytes) => bytes.subarray(4, 8).toString('latin1') === 'ftyp' },
  mp3: { kind: 'Audio', type: 'audio/mpeg', starts: (bytes) => opens(bytes, [0x49, 0x44, 0x33]) || (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0) },
  m4a: { kind: 'Audio', type: 'audio/mp4', starts: (bytes) => bytes.subarray(4, 8).toString('latin1') === 'ftyp' },
  ogg: { kind: 'Audio', type: 'audio/ogg', starts: (bytes) => opens(bytes, [0x4f, 0x67, 0x67, 0x53]) },
  docx: { kind: 'Document', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', starts: (bytes) => opens(bytes, ZIP) },
  xlsx: { kind: 'Document', type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', starts: (bytes) => opens(bytes, ZIP) },
  pptx: { kind: 'Document', type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', starts: (bytes) => opens(bytes, ZIP) },
  doc: { kind: 'Document', type: 'application/msword', starts: (bytes) => opens(bytes, OLE) },
  xls: { kind: 'Document', type: 'application/vnd.ms-excel', starts: (bytes) => opens(bytes, OLE) },
  ppt: { kind: 'Document', type: 'application/vnd.ms-powerpoint', starts: (bytes) => opens(bytes, OLE) },
  txt: { kind: 'Document', type: 'text/plain', starts: (bytes) => !bytes.includes(0) },
  csv: { kind: 'Document', type: 'text/csv', starts: (bytes) => !bytes.includes(0) },
};
export const LOCAL_KINDS = Object.keys(KINDS);

const opens = (bytes: Buffer, start: number[]): boolean => start.every((byte, index) => bytes[index] === byte);

// Characters a name may not hold: those Windows keeps for itself, a path's separators, and characters that do not show.
const NOT_IN_A_NAME = /[<>:"|?*\\/\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\p{Cs}]/u;
// Names that Windows gives to a device, whatever their ending.
const DEVICE = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(?:\..*)?$/i;

export interface LocalFile {
  // The name as it was asked for, inside the folder.
  name: string;
  kind: Kind;
  type: string;
  bytes: Buffer;
  // A fingerprint of the content, for the repeat guard. The content itself is kept only until it is uploaded.
  fingerprint: string;
}

// What is wrong with the name of a file inside the folder, or nothing. Every part of it is a plain name: a file, or a folder inside the folder.
export function problemInName(name: string): string | undefined {
  const parts = name.split('/');
  if (name.length > MAX_NAME_LENGTH || parts.some((part) => part.length > MAX_PART_LENGTH)) {
    return 'The name is too long.';
  }

  if (isAbsolute(name) || /^[A-Za-z]:/.test(name) || name.startsWith('\\') || name.startsWith('/') || name.includes('\\')) {
    return 'Give the file\'s name inside the folder, such as price-list.pdf or brochures/spring.pdf, not a full path. Separate folders with /.';
  }

  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') {
      return 'Give the file\'s name inside the folder: a name has no empty part, no "." and no "..".';
    }

    if (part.startsWith('.')) {
      return 'A hidden file or folder, whose name starts with a dot, is not sent.';
    }

    if (NOT_IN_A_NAME.test(part) || /[. ]$/.test(part) || part !== part.trim() || DEVICE.test(part)) {
      return 'The name holds a character or a form that a file name may not have here: no < > : " | ? * \\, no character that does not show, no blank at either end, no dot at the end, and no device name such as CON.';
    }
  }

  const ending = parse(name).ext.slice(1).toLowerCase();

  return KINDS[ending] ? undefined : `Only these kinds of file are sent: ${LOCAL_KINDS.join(', ')}.`;
}

// The folder the user named, checked: an absolute path to a folder that is not a drive's root, the home folder, or a folder that holds the home folder.
export async function folderOf(setting: string | undefined): Promise<string> {
  const named = setting?.trim();
  if (!named) {
    throw new UserError('Sending a file from the computer is off. The user turns it on by setting GLASSIX_FILES_FOLDER, in the env part of the app\'s settings for this server, to one folder that holds only files they are willing to send to customers. Until then, send a file as an https link, or ask the user to send it from Glassix.', 'files_off');
  }

  const unusable = new UserError('GLASSIX_FILES_FOLDER must be the full path of a folder that exists, such as C:/Users/you/Documents/Glassix outbox, and not a drive or the home folder itself. The user can fix it in the app\'s settings for this server.', 'files_folder');
  if (!isAbsolute(named)) {
    throw unusable;
  }

  const real = await fs.realpath(named).catch(() => {
    throw unusable;
  });
  const home = await fs.realpath(homedir()).catch(() => homedir());
  const toHome = relative(real, home);
  // A folder that is the home folder or holds it would make every file of the user readable.
  if (parse(real).root === real || toHome === '' || (!toHome.startsWith('..') && !isAbsolute(toHome)) || !(await fs.stat(real)).isDirectory()) {
    throw unusable;
  }

  return real;
}

// Reads one file of the folder, after every check. The content is returned to be uploaded, never to be shown.
export async function readLocalFile(folder: string, name: string): Promise<LocalFile> {
  const problem = problemInName(name);
  if (problem) {
    throw new UserError(`${quotedName(name)}: ${problem} Nothing was sent.`, 'local_file');
  }

  const missing = new UserError(`The folder for files has no file ${quotedName(name)}. Nothing was sent. Ask the user for the file's exact name in that folder.`, 'local_file');
  const real = await fs.realpath(join(folder, ...name.split('/'))).catch(() => {
    throw missing;
  });
  const inside = relative(folder, real);
  if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) {
    throw new UserError(`${quotedName(name)} leads out of the folder for files, through a link or a junction, so it is not sent. Nothing was sent.`, 'local_file');
  }

  // The real name is checked too: a link inside the folder may lead to a hidden file or to another kind.
  if (problemInName(inside.split(/[\\/]/).join('/')) || parse(real).ext.toLowerCase() !== parse(name).ext.toLowerCase()) {
    throw new UserError(`${quotedName(name)} leads to a file of another name or kind, so it is not sent. Nothing was sent.`, 'local_file');
  }

  const { kind, type, starts } = KINDS[parse(name).ext.slice(1).toLowerCase()] as (typeof KINDS)[string];
  // Opened once, and its kind, size and content are checked on what was opened. Between finding its real path and opening it, only a program on this computer
  // could put another file in its place, and such a program could read any file itself. Where the system has it, a last part that became a link meanwhile is not followed.
  const handle = await fs.open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => {
    throw new UserError(`${quotedName(name)} could not be opened. Nothing was sent.`, 'local_file');
  });
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new UserError(`${quotedName(name)} is not a regular file. Nothing was sent.`, 'local_file');
    }

    if (stat.nlink > 1) {
      throw new UserError(`${quotedName(name)} has another name elsewhere on the computer (a hard link), so it is not sent: that name could be outside the folder. Nothing was sent. Copy the file into the folder instead.`, 'local_file');
    }

    if (stat.size === 0 || stat.size > MAX_LOCAL_FILE_BYTES) {
      throw new UserError(`${quotedName(name)} ${stat.size === 0 ? 'is empty' : `has ${megabytes(stat.size)}, and a file from the computer can have at most ${megabytes(MAX_LOCAL_FILE_BYTES)}`}. Nothing was sent.`, 'local_file');
    }

    const bytes = Buffer.alloc(stat.size);
    let bytesRead = 0;
    for (let read = -1; read !== 0 && bytesRead < stat.size;) {
      ({ bytesRead: read } = await handle.read(bytes, bytesRead, stat.size - bytesRead, bytesRead));
      bytesRead += read;
    }

    if (bytesRead !== stat.size || !starts(bytes)) {
      throw new UserError(bytesRead !== stat.size ? `${quotedName(name)} changed while it was read. Nothing was sent.` : `${quotedName(name)} does not hold what its name says: it is not a ${parse(name).ext.slice(1).toLowerCase()} file. Nothing was sent.`, 'local_file');
    }

    return { name, kind, type, bytes, fingerprint: createHash('sha256').update(bytes).digest('base64') };
  } finally {
    await handle.close();
  }
}

// The files, each read once, in the order given.
export async function readLocalFiles(setting: string | undefined, names: string[]): Promise<LocalFile[]> {
  const folder = await folderOf(setting);
  const unique = [...new Set(names)];
  const files: LocalFile[] = [];
  for (const name of unique) {
    files.push(await readLocalFile(folder, name));
  }

  return files;
}

const megabytes = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1).replace(/\.0$/, '')} MB`;
// A name inside a message, in quotes that it cannot close, cut short.
export const quotedName = (name: string): string => `"${basename(name.replaceAll('\\', '/')).replace(new RegExp(NOT_IN_A_NAME.source, 'gu'), '').slice(0, 100)}"`;

// One file as a multipart form, the way an upload is sent. The name is sent twice, as plain letters for old readers and whole in UTF-8.
export function formOf(file: LocalFile, boundary: string): Buffer {
  const fileName = basename(file.name);
  const plain = fileName.replace(/[^\x20-\x7e]/g, '_').replaceAll('"', '_');
  const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${plain}"; filename*=UTF-8''${encodeURIComponent(fileName)}\r\nContent-Type: ${file.type}\r\n\r\n`;

  return Buffer.concat([Buffer.from(head, 'utf8'), file.bytes, Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')]);
}
