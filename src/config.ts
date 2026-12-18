// Where the server sends its requests. Both settings come from the environment the MCP client starts the server with, never from a tool call, so nothing in a conversation can change them.

export const DEFAULT_BASE_DOMAIN = 'glassix.com';

export interface Config {
  workspace: string;
  // The workspace's host name, such as acme.glassix.com. Every request goes to https on this host and nowhere else.
  host: string;
  isDefaultDomain: boolean;
  // The folder that export_conversation writes its files into, as the user wrote it. Left out, exporting is off. It is checked when a file is written.
  exportFolder?: string;
}

// An error whose message is written for the user and is safe to show in the conversation.
export class UserError extends Error {
  constructor(message: string, readonly code = 'error') {
    super(message);
  }
}

const WORKSPACE = /^[a-z0-9-]{4,20}$/;
const HOST_NAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const MAX_HOST_LENGTH = 253;

export function readConfig(env: Record<string, string | undefined>): Config {
  const workspace = (env.GLASSIX_WORKSPACE ?? '').trim().toLowerCase();
  if (!WORKSPACE.test(workspace) || workspace.startsWith('-') || workspace.endsWith('-')) {
    throw new UserError('Set GLASSIX_WORKSPACE to your Glassix workspace name: the first part of your Glassix address, 4 to 20 letters, digits or hyphens.');
  }

  const baseDomain = (env.GLASSIX_BASE_DOMAIN ?? '').trim().toLowerCase() || DEFAULT_BASE_DOMAIN;
  const host = `${workspace}.${baseDomain}`;
  if (!HOST_NAME.test(baseDomain) || host.length > MAX_HOST_LENGTH) {
    throw new UserError(`GLASSIX_BASE_DOMAIN must be a plain host name such as ${DEFAULT_BASE_DOMAIN}, with no https://, port or path.`);
  }

  const exportFolder = (env.GLASSIX_EXPORT_FOLDER ?? '').trim();

  return { workspace, host, isDefaultDomain: baseDomain === DEFAULT_BASE_DOMAIN, ...(exportFolder ? { exportFolder } : {}) };
}
