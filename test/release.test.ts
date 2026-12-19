// The Claude Desktop extension's manifest and the npm package must agree with the server they carry.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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

// The Claude plugin (plugin/) starts the published package, and the repository is its marketplace (.claude-plugin/).
const plugin = JSON.parse(text('plugin/.claude-plugin/plugin.json'));
const marketplace = JSON.parse(text('.claude-plugin/marketplace.json'));

test('the plugin starts this version of the package with npx, pinned, and with no shell around it', () => {
  assert.equal(plugin.version, pkg.version);
  assert.deepEqual(Object.keys(plugin.mcpServers), ['glassix']);
  assert.deepEqual(plugin.mcpServers.glassix, {
    command: 'npx',
    args: ['-y', `${pkg.name}@${pkg.version}`],
    // Each option under the one name Anthropic's directory accepts for it: CLAUDE_PLUGIN_OPTION_ and the option's key in capitals, with exactly the option as its value.
    env: Object.fromEntries(Object.keys(plugin.userConfig).map((key) => [`CLAUDE_PLUGIN_OPTION_${key.toUpperCase()}`, `\${user_config.${key}}`])),
  });
  // The server reads every one of them: it is the extension's setting under the plugin's name.
  assert.deepEqual(Object.keys(plugin.mcpServers.glassix.env).map((name) => name.replace(/^CLAUDE_PLUGIN_OPTION_/, 'GLASSIX_')), Object.keys(manifest.server.mcp_config.env));
  assert.equal(readConfig({ CLAUDE_PLUGIN_OPTION_WORKSPACE: 'acme', CLAUDE_PLUGIN_OPTION_BASE_DOMAIN: plugin.userConfig.base_domain.default }).host, `acme.${DEFAULT_BASE_DOMAIN}`);
});

test('the plugin asks for the same settings as the extension, and for no secret', () => {
  assert.deepEqual(Object.keys(plugin.userConfig), Object.keys(manifest.user_config));
  for (const [key, option] of Object.entries<Record<string, unknown>>(plugin.userConfig)) {
    const { type, title, description, required, default: fallback } = manifest.user_config[key];
    assert.deepEqual(option, { type, title, description, required, ...(fallback === undefined ? {} : { default: fallback }) }, key);
  }
});

test('the plugin has the package\'s licence, the privacy policy, and links only to glassix.com and this repository', () => {
  assert.equal(plugin.license, pkg.license);
  assert.equal(plugin.privacyPolicyUrl, manifest.privacy_policies[0]);
  const urls = [plugin.homepage, plugin.repository, plugin.documentationUrl, plugin.supportUrl, plugin.privacyPolicyUrl, plugin.author.url, marketplace.owner.url];
  for (const url of urls) assert.match(url, /^https:\/\/(?:www\.glassix\.com(?:\/|$)|github\.com\/Glassix\/glassix-mcp(?:[/#]|$))/, url);
});

test('the marketplace lists the plugin from its folder, under the plugin\'s own name', () => {
  assert.equal(marketplace.name, 'glassix');
  assert.deepEqual(marketplace.plugins.map((entry: { name: string; source: string }) => [entry.name, entry.source]), [[plugin.name, './plugin']]);
  assert.equal(marketplace.plugins[0].version, undefined, 'the version comes from plugin.json only');
});

test('the plugin folder holds only its manifest, its icon and a README of at least 40 words outside code', () => {
  const folder = new URL('../../plugin/', import.meta.url);
  const files = readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name).slice(fileURLToPath(folder).length).replaceAll('\\', '/'));
  assert.deepEqual(files.filter((file) => file !== '.claude-plugin/icon.png').sort(), ['.claude-plugin/plugin.json', 'README.md']);
  const readme = text('plugin/README.md').replace(/```[\s\S]*?```/g, '');
  assert.ok(readme.split(/\s+/).filter(Boolean).length >= 40);
});
