// The Claude Desktop extension's manifest and the npm package must agree with the server they carry.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DEFAULT_BASE_DOMAIN, readConfig, setting } from '../src/config.js';
import { EXPORT_TOOL } from '../src/export.js';
import { MOVE_TOOLS } from '../src/move.js';
import { READ_TOOLS } from '../src/tools.js';
import { WRITE_TOOLS } from '../src/writes.js';

// The tests run from dist/test, two folders below the repository.
const text = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');

const manifestText = text('manifest.json');
const manifest = JSON.parse(manifestText);
const pkg = JSON.parse(text('package.json'));
const index = text('src/index.ts');

test('the manifest, the package and the server have one version', () => {
  assert.equal(manifest.version, pkg.version);
  assert.match(index, new RegExp(`name: 'glassix-mcp', title: '[^']+', version: '${pkg.version.replaceAll('.', '\\.')}'`));
});

test('the manifest names every tool the server registers, and no other', () => {
  const accountTools = [...index.matchAll(/registerTool\(\s*'([a-z_]+)'/g)].map((match) => match[1]);
  const registered = [...accountTools, ...[...READ_TOOLS, ...WRITE_TOOLS, ...MOVE_TOOLS, EXPORT_TOOL].map((tool) => tool.name)];

  assert.deepEqual(accountTools, ['sign_in', 'who_am_i', 'sign_out']);
  assert.deepEqual(manifest.tools.map((tool: { name: string }) => tool.name).sort(), registered.sort());
});

test('the extension starts the built server that the package also runs', () => {
  assert.equal(manifest.server.type, 'node');
  assert.equal(manifest.server.entry_point, pkg.bin['glassix-mcp']);
  assert.deepEqual(manifest.server.mcp_config.args, [`\${__dirname}/${pkg.bin['glassix-mcp']}`]);
  assert.deepEqual(pkg.files, ['dist/src']);
});

test('the extension asks for the workspace and, as options, the base domain, the export folder and the folder of files to send, and asks for no secret', () => {
  assert.deepEqual(manifest.server.mcp_config.env, {
    GLASSIX_WORKSPACE: '${user_config.workspace}',
    GLASSIX_BASE_DOMAIN: '${user_config.base_domain}',
    GLASSIX_EXPORT_FOLDER: '${user_config.export_folder}',
    GLASSIX_FILES_FOLDER: '${user_config.files_folder}',
  });
  assert.deepEqual(Object.keys(manifest.user_config), ['workspace', 'base_domain', 'export_folder', 'files_folder']);
  assert.equal(manifest.user_config.workspace.required, true);
  assert.equal(manifest.user_config.workspace.default, undefined);
  // An optional setting with no default would reach the server as the text "${user_config.base_domain}".
  assert.equal(manifest.user_config.base_domain.required, false);
  assert.equal(manifest.user_config.base_domain.default, DEFAULT_BASE_DOMAIN);
  assert.equal(readConfig({ GLASSIX_WORKSPACE: 'acme', GLASSIX_BASE_DOMAIN: manifest.user_config.base_domain.default }).isDefaultDomain, true);

  // Exporting stays off unless the user chooses a folder: empty, or left as the placeholder, the setting is not set.
  assert.equal(manifest.user_config.export_folder.type, 'directory');
  assert.equal(manifest.user_config.export_folder.required, false);
  assert.equal(manifest.user_config.export_folder.default, '');
  for (const value of ['', '${user_config.export_folder}']) {
    assert.equal(readConfig({ GLASSIX_WORKSPACE: 'acme', GLASSIX_EXPORT_FOLDER: value }).exportFolder, undefined);
  }

  // Sending files from the computer stays off the same way: the server reads the setting through setting(), and an empty folder is off.
  assert.equal(manifest.user_config.files_folder.type, 'directory');
  assert.equal(manifest.user_config.files_folder.required, false);
  assert.equal(manifest.user_config.files_folder.default, '');
  assert.match(index, /setting\(process\.env, 'GLASSIX_FILES_FOLDER'\)\) \}/);
  for (const value of ['', '${user_config.files_folder}']) {
    assert.equal(setting({ GLASSIX_FILES_FOLDER: value }, 'GLASSIX_FILES_FOLDER'), '');
  }

  assert.equal(manifest.user_config.workspace.type, 'string');
  assert.equal(manifest.user_config.base_domain.type, 'string');
  for (const option of Object.values<{ sensitive?: boolean }>(manifest.user_config)) {
    assert.notEqual(option.sensitive, true);
  }
});

test('the manifest names no host but glassix.com and the repository on github.com', () => {
  const hosts = new Set(manifestText.toLowerCase().match(/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|io|dev|app|local|internal|test)\b/g));

  assert.deepEqual([...hosts].filter((host) => host !== 'glassix.com' && !host.endsWith('.glassix.com') && host !== 'github.com'), []);
  assert.doesNotMatch(manifestText, /localhost|127\.0\.0\.1|:\d{2,5}\b/);
});

test('the manifest links to the Glassix privacy policy', () => {
  assert.deepEqual(manifest.privacy_policies, ['https://www.glassix.com/privacy-policy']);
});

test('the package publishes in public, with provenance, from this repository', () => {
  // Unscoped: Glassix's npm account owns no organisation, so it has no scope to publish under.
  assert.equal(pkg.name, 'glassix-mcp');
  assert.equal(pkg.license, 'Apache-2.0');
  assert.equal(manifest.license, pkg.license);
  assert.match(text('LICENSE'), /Apache License\s+Version 2\.0, January 2004/);
  assert.equal(pkg.bin['glassix-mcp'], manifest.server.entry_point);
  assert.equal(pkg.private, undefined);
  assert.deepEqual(pkg.publishConfig, { access: 'public', provenance: true });
  assert.equal(pkg.repository.url, 'git+https://github.com/Glassix/glassix-mcp.git');
  assert.equal(manifest.repository.url, 'https://github.com/Glassix/glassix-mcp');
  assert.match(pkg.scripts.prepack, /clean.*tsc/);
});
