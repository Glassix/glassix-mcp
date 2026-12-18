// Starts the server with the command given, as an MCP client would, and checks that it answers:
// it must list the tools that manifest.json names, and "who am I" must answer "Not signed in", which loads the
// keychain module's native binary and reads the keychain. Nothing is sent to Glassix.
//
//   node scripts/smoke.mjs node dist/src/index.js
//   node scripts/smoke.mjs npx --yes ./glassix-mcp-0.5.0.tgz
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [command, ...args] = process.argv.slice(2);
if (!command) {
  console.error('Usage: node scripts/smoke.mjs <command> [arguments...]');
  process.exit(2);
}

const expected = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf8')).tools.map((tool) => tool.name).sort();

// A workspace name that is valid and has no saved sign-in, so no tool goes to the network.
const transport = new StdioClientTransport({ command, args, env: { ...getDefaultEnvironment(), GLASSIX_WORKSPACE: 'smoke-test' }, stderr: 'inherit' });
const client = new Client({ name: 'glassix-mcp-smoke', version: '1.0.0' });
const timer = setTimeout(() => {
  console.error('smoke: the server did not answer within 120 seconds.');
  process.exit(1);
}, 120_000);

try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name).sort();
  if (JSON.stringify(names) !== JSON.stringify(expected)) {
    throw new Error(`The server lists ${names.join(', ')}; manifest.json names ${expected.join(', ')}.`);
  }

  const answer = await client.callTool({ name: 'who_am_i', arguments: {} });
  const text = answer.content?.[0]?.text ?? '';
  if (answer.isError || !text.startsWith('Not signed in')) {
    throw new Error(`who_am_i answered: ${text}`);
  }

  console.log(`smoke: ${names.length} tools listed; who_am_i: ${text}`);
} catch (error) {
  console.error(`smoke: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  await client.close();
}
