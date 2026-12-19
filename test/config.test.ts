import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readConfig, setting, UserError } from '../src/config.js';

test('the default host is the workspace at glassix.com', () => {
  assert.deepEqual(readConfig({ GLASSIX_WORKSPACE: 'acme' }), { workspace: 'acme', host: 'acme.glassix.com', isDefaultDomain: true });
  assert.deepEqual(readConfig({ GLASSIX_WORKSPACE: '  Acme-Support1 ' }).host, 'acme-support1.glassix.com');
});

test('a base domain override changes the host and is marked as not the default', () => {
  const config = readConfig({ GLASSIX_WORKSPACE: 'acme', GLASSIX_BASE_DOMAIN: ' Staging.Example.org ' });

  assert.deepEqual(config, { workspace: 'acme', host: 'acme.staging.example.org', isDefaultDomain: false });
  assert.equal(readConfig({ GLASSIX_WORKSPACE: 'acme', GLASSIX_BASE_DOMAIN: 'glassix.com' }).isDefaultDomain, true);
});

test('a workspace name that is not a plain slug of 4 to 20 characters is refused', () => {
  const refused = [undefined, '', 'abc', 'a'.repeat(21), 'ac me', 'acme.evil', 'acme/x', 'acme@evil.example', 'acme:443', 'acme?x', 'acme#x', '-acme', 'acme-', 'acmé1', 'ac_me'];

  for (const workspace of refused) {
    assert.throws(() => readConfig({ GLASSIX_WORKSPACE: workspace }), UserError, String(workspace));
  }
});

test('a base domain that is not a plain host name is refused', () => {
  const refused = [
    'https://example.org', 'example.org/path', 'example.org:8443', 'example.org?x=1', 'example.org#x', 'user@example.org',
    'example', '127.0.0.1', '[::1]', 'example..org', '-example.org', 'example-.org', 'exa mple.org', 'example.org.', `${'a'.repeat(64)}.org`,
    `${'a.'.repeat(125)}org`,
  ];

  for (const baseDomain of refused) {
    assert.throws(() => readConfig({ GLASSIX_WORKSPACE: 'acme', GLASSIX_BASE_DOMAIN: baseDomain }), UserError, baseDomain);
  }
});

test('the export folder is read, and a placeholder that an extension leaves for an empty setting is no setting', () => {
  assert.equal(readConfig({ GLASSIX_WORKSPACE: 'acme', GLASSIX_EXPORT_FOLDER: ' /Users/dana/Exports ' }).exportFolder, '/Users/dana/Exports');
  for (const empty of [undefined, '', '  ', '${user_config.export_folder}', '${anything}']) {
    assert.equal('exportFolder' in readConfig({ GLASSIX_WORKSPACE: 'acme', GLASSIX_EXPORT_FOLDER: empty }), false, String(empty));
  }
});

test('the settings are read under the Claude plugin\'s names too, and the GLASSIX_ name wins', () => {
  const plugin = readConfig({ CLAUDE_PLUGIN_OPTION_WORKSPACE: ' Acme ', CLAUDE_PLUGIN_OPTION_BASE_DOMAIN: 'glassix.com', CLAUDE_PLUGIN_OPTION_EXPORT_FOLDER: '/Users/dana/Exports' });
  assert.deepEqual(plugin, { workspace: 'acme', host: 'acme.glassix.com', isDefaultDomain: true, exportFolder: '/Users/dana/Exports' });
  assert.equal(setting({ CLAUDE_PLUGIN_OPTION_FILES_FOLDER: ' /Users/dana/Outbox ' }, 'GLASSIX_FILES_FOLDER'), '/Users/dana/Outbox');

  // Both names: the GLASSIX_ one is used, for the place the requests go to as for the folders.
  const both = readConfig({ GLASSIX_WORKSPACE: 'acme', CLAUDE_PLUGIN_OPTION_WORKSPACE: 'other', GLASSIX_BASE_DOMAIN: 'glassix.com', CLAUDE_PLUGIN_OPTION_BASE_DOMAIN: 'staging.example.org' });
  assert.deepEqual([both.host, both.isDefaultDomain], ['acme.glassix.com', true]);
  assert.equal(setting({ GLASSIX_FILES_FOLDER: '/one', CLAUDE_PLUGIN_OPTION_FILES_FOLDER: '/two' }, 'GLASSIX_FILES_FOLDER'), '/one');

  // An option the user left empty comes as nothing or as its placeholder: that is no setting, under either name.
  for (const empty of ['', '  ', '${user_config.export_folder}']) {
    assert.equal('exportFolder' in readConfig({ CLAUDE_PLUGIN_OPTION_WORKSPACE: 'acme', CLAUDE_PLUGIN_OPTION_EXPORT_FOLDER: empty }), false, empty);
    assert.equal(setting({ CLAUDE_PLUGIN_OPTION_FILES_FOLDER: empty }, 'GLASSIX_FILES_FOLDER'), '', empty);
  }

  // The plugin's name is checked as strictly as the other one, and only these names are read.
  assert.throws(() => readConfig({ CLAUDE_PLUGIN_OPTION_WORKSPACE: 'acme', CLAUDE_PLUGIN_OPTION_BASE_DOMAIN: '127.0.0.1' }), UserError);
  assert.throws(() => readConfig({ CLAUDE_PLUGIN_OPTION_WORKSPACE: 'a/b' }), UserError);
  assert.throws(() => readConfig({ PLUGIN_OPTION_WORKSPACE: 'acme', WORKSPACE: 'acme' }), UserError);
});
