# Glassix plugin for Claude

Lets Claude work with your Glassix conversations: search and read them, read contacts, users, tags, canned replies and channels, send messages and notes, open, close, snooze, assign, tag and summarise conversations, move one to another department, and save one as a PDF or HTML file. It acts as you, through the Glassix public API, and can do only what your Glassix user may.

## Install

In Claude Code (2.1.275 or later):

```
/plugin install glassix --marketplace Glassix/glassix-mcp
```

Or, from a terminal:

```
claude plugin marketplace add Glassix/glassix-mcp
claude plugin install glassix@glassix
```

## What it runs

The plugin holds no code. It starts the MCP server from the npm package [`glassix-mcp`](https://www.npmjs.com/package/glassix-mcp), at the exact version in `.claude-plugin/plugin.json`, with `npx`. npm downloads the package the first time. Each version is built from the [Glassix/glassix-mcp](https://github.com/Glassix/glassix-mcp) repository by GitHub Actions and published with provenance, so you can see which commit it came from. You need [Node.js](https://nodejs.org) 22 or later.

## Settings

When you turn the plugin on, Claude asks for:

- **Workspace name** (required): the first part of your Glassix address, `your-workspace` in `your-workspace.glassix.com`.
- **Base domain (advanced)**: leave it as `glassix.com`.
- **Folder for exported conversations** (optional): where exported conversations are saved. Empty keeps exporting off.
- **Folder of files you can send** (optional): the one folder whose files may be sent to customers. Empty keeps it off.

No API key or password is asked for, and none is accepted.

## Signing in

Ask Claude to sign in to Glassix. The server opens the Glassix approval page in your browser and shows a six-digit code; press **Allow** only when the page shows the same code. The sign-in is kept in your system's keychain (Keychain on macOS, Credential Manager on Windows), never in a file, and lasts up to 7 days.

## What it sends, and where

- Every request goes over https to your workspace at `glassix.com` (or the base domain you set), and to no other host.
- It reads files only from the folder of files you set, and writes files only to the export folder you set.
- It sends no analytics and no usage data.

The full documentation, the list of tools and their limits are in the [repository's README](https://github.com/Glassix/glassix-mcp#readme). Licensed under the [Apache License 2.0](https://github.com/Glassix/glassix-mcp/blob/main/LICENSE).
