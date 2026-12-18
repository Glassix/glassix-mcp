// Builds the Claude Desktop extension, build/glassix-mcp-<version>.mcpb: a zip that holds manifest.json, the built server and its
// production dependencies. Run it with `npm run bundle`, which validates the manifest and builds the server first.
//
// The same commit gives the same bytes on any computer with the same Node.js major version:
// - the dependencies come from package-lock.json;
// - the keychain module's native binaries for every supported platform are taken from the lockfile, whatever platform builds,
//   and each is checked against the lockfile's hash and for the platform it is meant for;
// - the zip lists its files in a fixed order, with a fixed time and fixed permissions.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { constants, crc32, deflateRawSync, gunzipSync } from 'node:zlib';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'build');
const STAGE = join(OUT, 'bundle');

const KEYRING = '@napi-rs/keyring';
// The platforms Claude Desktop runs on. Each gets the binary the keychain module loads there.
// machine: the Mach-O cpu type or the PE machine the binary must be built for.
const TARGETS = [
  { name: `${KEYRING}-darwin-arm64`, file: 'keyring.darwin-arm64.node', format: 'mach-o', machine: 0x0100000c },
  { name: `${KEYRING}-darwin-x64`, file: 'keyring.darwin-x64.node', format: 'mach-o', machine: 0x01000007 },
  { name: `${KEYRING}-win32-arm64-msvc`, file: 'keyring.win32-arm64-msvc.node', format: 'pe', machine: 0xaa64 },
  { name: `${KEYRING}-win32-x64-msvc`, file: 'keyring.win32-x64-msvc.node', format: 'pe', machine: 0x8664 },
];

// Not needed to run the server: type declarations, TypeScript sources and source maps.
const LEFT_OUT = /\.(?:d\.[cm]?ts|[cm]?ts|map)$/;

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

function fail(message) {
  console.error(`bundle: ${message}`);
  process.exit(1);
}

const pkg = readJson(join(ROOT, 'package.json'));
const lock = readJson(join(ROOT, 'package-lock.json'));
const manifest = readJson(join(ROOT, 'manifest.json'));

if (typeof crc32 !== 'function') {
  fail(`Node.js ${process.version} has no zlib.crc32. Use Node.js 22.2 or later.`);
}
if (manifest.version !== pkg.version) {
  fail(`manifest.json has version ${manifest.version} and package.json ${pkg.version}. Give both the same version.`);
}
if (!existsSync(join(ROOT, manifest.server.entry_point))) {
  fail('The server is not built. Run `npm run bundle`, which builds it first.');
}

// 1. The server and the files that go beside it.
rmSync(STAGE, { recursive: true, force: true });
mkdirSync(STAGE, { recursive: true });
cpSync(join(ROOT, 'dist', 'src'), join(STAGE, 'dist', 'src'), { recursive: true, filter: (from) => !LEFT_OUT.test(from) });
for (const file of ['manifest.json', 'LICENSE', 'README.md', 'package-lock.json']) {
  cpSync(join(ROOT, file), join(STAGE, file));
}
writeFileSync(join(STAGE, 'package.json'), JSON.stringify(pkg, null, 2));

// 2. The production dependencies, exactly as the lockfile has them. No install script runs.
execFileSync('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'], {
  cwd: STAGE,
  stdio: 'inherit',
  // npm is a .cmd file on Windows. The arguments are fixed, so the shell sees nothing from outside.
  shell: process.platform === 'win32',
});

// The package.json the server needs at run time ("type": "module"), without the scripts and the development tools.
const { name, version, description, license, type, dependencies } = pkg;
writeFileSync(join(STAGE, 'package.json'), `${JSON.stringify({ name, version, description, license, type, private: true, dependencies }, null, 2)}\n`);
rmSync(join(STAGE, 'package-lock.json'));

// 3. The keychain module's binaries. npm installed only the one for this computer: replace it with the supported set.
const modules = join(STAGE, 'node_modules');
for (const entry of readdirSync(join(modules, '@napi-rs'))) {
  if (entry.startsWith('keyring-')) {
    rmSync(join(modules, '@napi-rs', entry), { recursive: true });
  }
}

const keyringVersion = lock.packages[`node_modules/${KEYRING}`]?.version;
for (const target of TARGETS) {
  const locked = lock.packages[`node_modules/${target.name}`];
  if (!locked || locked.version !== keyringVersion || !locked.resolved?.startsWith('https://registry.npmjs.org/') || !locked.integrity?.startsWith('sha512-')) {
    fail(`package-lock.json has no usable entry for ${target.name}@${keyringVersion}.`);
  }

  const response = await fetch(locked.resolved, { redirect: 'error' });
  if (!response.ok) {
    fail(`${target.name}: the registry answered ${response.status}.`);
  }

  const tarball = Buffer.from(await response.arrayBuffer());
  if (`sha512-${createHash('sha512').update(tarball).digest('base64')}` !== locked.integrity) {
    fail(`${target.name}: the download does not match the hash in package-lock.json.`);
  }

  const into = join(modules, ...target.name.split('/'));
  untar(gunzipSync(tarball), into);
  checkBinary(readFileSync(join(into, target.file)), target);
}

// 4. The zip.
const files = listFiles(STAGE).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
const zip = zipOf(files.map((path) => ({ path, data: readFileSync(join(STAGE, ...path.split('/'))) })));
const output = join(OUT, `${manifest.name}-${manifest.version}.mcpb`);
writeFileSync(output, zip);

console.log(`bundle: ${relative(ROOT, output)}`);
console.log(`  files:   ${files.length}`);
console.log(`  size:    ${zip.length} bytes`);
console.log(`  sha256:  ${createHash('sha256').update(zip).digest('hex')}`);
console.log(`  keychain binaries: ${TARGETS.map((target) => target.name.slice(KEYRING.length + 1)).join(', ')}`);

// Every file under the folder, by its path with forward slashes. npm's own records and command links stay out.
function listFiles(folder) {
  const found = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== '.bin' && entry.name !== '.cache') {
          walk(path);
        }
      } else if (entry.isFile() && entry.name !== '.package-lock.json' && !LEFT_OUT.test(entry.name)) {
        found.push(relative(folder, path).split(sep).join('/'));
      } else if (!entry.isFile()) {
        fail(`${relative(folder, path)} is neither a file nor a folder.`);
      }
    }
  };
  walk(folder);
  return found;
}

// Unpacks an npm package tarball: its files are under package/. Only plain files and folders are taken.
function untar(tar, into) {
  let paxPath;
  for (let at = 0; at + 512 <= tar.length; ) {
    const header = tar.subarray(at, at + 512);
    if (header.every((byte) => byte === 0)) {
      break;
    }

    const text = (from, to) => header.subarray(from, to).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(text(124, 136).trim() || '0', 8);
    const kind = String.fromCharCode(header[156] || 0x30);
    const prefix = text(345, 500);
    const body = tar.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;

    if (kind === 'x') {
      paxPath = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString('utf8'))?.[1];
      continue;
    }
    if (kind === 'g') {
      continue;
    }

    const path = paxPath ?? (prefix ? `${prefix}/${text(0, 100)}` : text(0, 100));
    paxPath = undefined;
    const inside = posix.normalize(path).replace(/^package\//, '');
    if (!path.startsWith('package/') || inside.startsWith('..') || posix.isAbsolute(inside)) {
      fail(`The tarball holds an unexpected path: ${path}`);
    }

    if (kind === '5') {
      mkdirSync(join(into, inside), { recursive: true });
    } else if (kind === '0') {
      mkdirSync(dirname(join(into, inside)), { recursive: true });
      writeFileSync(join(into, inside), body);
    } else {
      fail(`The tarball holds an entry of kind ${kind}: ${path}`);
    }
  }
}

// The binary must be a Mach-O or PE file for the platform it is named after.
function checkBinary(data, target) {
  let machine;
  if (target.format === 'mach-o') {
    machine = data.readUInt32LE(0) === 0xfeedfacf ? data.readUInt32LE(4) : undefined;
  } else if (data.readUInt16LE(0) === 0x5a4d) {
    const pe = data.readUInt32LE(0x3c);
    machine = data.readUInt32LE(pe) === 0x00004550 ? data.readUInt16LE(pe + 4) : undefined;
  }

  if (machine !== target.machine) {
    fail(`${target.file} is not a ${target.format} binary for the platform it is named after.`);
  }
}

// A zip with a fixed order, time (1980-01-01 00:00) and permissions (rw-r--r--), so that the same files give the same bytes.
function zipOf(entries) {
  const DOS_TIME = 0;
  const DOS_DATE = (1 << 5) | 1;
  const UTF8 = 0x0800;
  const MADE_BY_UNIX = (3 << 8) | 20;
  const MODE = (0o100644 << 16) >>> 0;

  const parts = [];
  const central = [];
  let offset = 0;

  for (const { path, data } of entries) {
    const name = Buffer.from(path, 'utf8');
    const packed = deflateRawSync(data, { level: constants.Z_BEST_COMPRESSION });
    const stored = packed.length >= data.length;
    const body = stored ? data : packed;
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(UTF8, 6);
    local.writeUInt16LE(stored ? 0 : 8, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);

    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(MADE_BY_UNIX, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(UTF8, 8);
    header.writeUInt16LE(stored ? 0 : 8, 10);
    header.writeUInt16LE(DOS_TIME, 12);
    header.writeUInt16LE(DOS_DATE, 14);
    header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(body.length, 20);
    header.writeUInt32LE(data.length, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE(MODE, 38);
    header.writeUInt32LE(offset, 42);

    parts.push(local, name, body);
    central.push(header, name);
    offset += local.length + name.length + body.length;
  }

  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);

  if (entries.length > 0xffff || offset + directory.length > 0xffffffff) {
    fail('The bundle is too large for a zip without zip64.');
  }

  return Buffer.concat([...parts, directory, end]);
}
