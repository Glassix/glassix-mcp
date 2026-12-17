# Glassix MCP connector

An MCP server that lets an AI assistant, such as Claude, work with your Glassix conversations. It runs on your own computer, and you sign in through the browser with your normal Glassix login.

Status: work in progress. Today it signs you in and reads: it searches conversations, shows your inbox, and reads conversations, contacts, users, tags and canned replies. The tools that act on conversations (send a message, assign, close) come next. It is not on npm yet, so for now it is built from this repository.

## What you need

- Node.js 22 or later.
- A Glassix workspace where an admin has turned on **Enable the Glassix MCP connector** in the workspace's Security settings. It is off by default.

The connector never takes a Glassix API key or secret, and has no setting for one. The browser sign-in is the only way in.

## Build

```
npm ci
npm run build
```

The server is then `dist/src/index.js`.

## Add it to Claude Desktop

Open Settings, Developer, Edit Config, and add the server to `claude_desktop_config.json`. Use your own workspace name and the full path to this folder:

```json
{
  "mcpServers": {
    "glassix": {
      "command": "node",
      "args": ["/full/path/to/glassix-mcp/dist/src/index.js"],
      "env": { "GLASSIX_WORKSPACE": "your-workspace" }
    }
  }
}
```

Restart Claude Desktop.

## Add it to Claude Code

```
claude mcp add glassix --env GLASSIX_WORKSPACE=your-workspace -- node /full/path/to/glassix-mcp/dist/src/index.js
```

## Settings

Both are environment variables that the MCP client passes to the server. No tool can change them, so nothing in a conversation can change where the server sends requests.

| Setting | Meaning |
|---|---|
| `GLASSIX_WORKSPACE` | Required. Your workspace name: the first part of your Glassix address (`your-workspace` in `your-workspace.glassix.com`). 4 to 20 letters, digits or hyphens. |
| `GLASSIX_BASE_DOMAIN` | Optional. Replaces `glassix.com` with another plain host name. Requests always go over https. When it is set, the sign-in message names the host, so you can see that the sign-in is not at glassix.com. |

## Signing in

Ask your assistant to sign in to Glassix. The server opens the Glassix approval page in your browser and gives the assistant a six-digit confirmation code to show you. Press **Allow** only when the page shows the same code. If someone else started the sign-in, the codes differ. Afterwards, "who am I" shows which user is signed in.

A sign-in lasts 7 days (12 hours for Glassix support staff). It also ends when your computer's IP address changes (another network, for example), when your password changes, when you are locked out, or when you sign out. Then the browser approval is needed again.

## Tools

| Tool | What it does |
|---|---|
| Sign in (`sign_in`) | Opens the approval page and returns the confirmation code. |
| Who am I (`who_am_i`) | Shows the signed-in user, the workspace and the departments. |
| Sign out (`sign_out`) | Ends the sign-in at Glassix and removes it from this computer. |
| Search conversations (`search_conversations`) | Finds conversations by text, phone number, email, owner, state, tags and opening date. 20 per department and page. |
| My inbox (`my_inbox`) | Lists the open conversations that are waiting: yours, the unassigned ones, or all. |
| Get conversation (`get_conversation`) | Reads one conversation with its messages, notes and events. |
| List conversations by date (`list_conversations_by_date`) | Lists every conversation of a time frame of up to one month. |
| Get contact (`get_contact`) | Reads a customer's contact: name, phone numbers, email addresses. |
| List users (`list_users`) | Lists a department's users with their status, roles and teams. |
| List tags (`list_tags`) | Lists a department's tags. |
| List canned replies (`list_canned_replies`) | Lists a department's canned replies, or the ones that hold a text. |
| My status (`my_status`) | Shows your own status in each department. |

Every tool reads through the documented [Glassix public API](https://docs.glassix.com), as you: it sees what your user may see, and nothing else. None of these tools changes anything in Glassix.

### Departments

The Glassix API answers for one department at a time. When you are in several, a tool asks each of them and gives one answer, and names the department on every conversation. To ask one department only, name it: every tool takes a department, by its name or by its id as "who am I" shows it. Two departments with the same name are told apart by their ids.

A user in more than 20 departments names the department on every request.

### What the assistant gets

The tools return short answers, not everything Glassix holds:

- A conversation in a list has its id, department, state, subject, owner, customers, channel, tags, dates and summary. Its messages come only with "get conversation".
- A long message is cut at 4,000 characters, and an answer at about 60 KB. The answer says what was left out.
- A message that came as html only is read as text. Nothing inside a tag or a comment is passed on.
- A file in a conversation is given by its name and kind. The address that opens the file is not passed on.
- Technical details of a conversation, such as the customer's IP address and browser, are not passed on.

### Limits

Glassix limits how many requests a user can send to each kind of request per minute, in each department. The limits depend on your workspace's plan and are listed in the [rate limits guide](https://docs.glassix.com/docs/rate-limits). When one is reached the tool says so, and it works again in the next minute. Users, tags and canned replies are kept in the server's memory for a while (1 to 10 minutes), because their limits are low.

## What is stored, and where

| What | Where | For how long |
|---|---|---|
| The sign-in (a refresh token) and the kind of network address it was made over (IPv4 or IPv6) | The operating system's keychain: Windows Credential Manager, macOS Keychain, or the Secret Service on Linux (GNOME Keyring, KWallet). One entry per workspace address, under the service name `glassix-mcp`. On Linux without a Secret Service it goes to the kernel keyring, which is emptied when you log out. | Until you sign out, or until the server next uses it and Glassix answers that it has ended |
| Access tokens for the Glassix API | The server's memory only | Up to 3 hours, or until the server stops |
| Lists of users, tags and canned replies, and the department each conversation was seen in | The server's memory only | 1 to 10 minutes for the lists. Until the server stops for the rest. All of it is dropped when another sign-in is saved. |
| A lock file, `.glassix-mcp/<workspace address>.lock` in your home folder | Disk. It holds a random id and nothing else. | While a request to the Glassix sign-in service is running. If the server is killed in that moment the file stays until the next request. The folder itself stays. |

No token is ever written to a file or a log, and no tool returns one.

## Security notes

- The server talks to one host only: your workspace address, over https. It does not follow redirects. A saved sign-in is only ever sent to the address that issued it. Every request of a sign-in leaves over the same kind of network address (IPv4 or IPv6) the sign-in was made over.
- Subjects, names and messages are written by customers and other people, and an assistant reads them. They may hold text that tries to give the assistant instructions. The server tells the assistant to treat them as information only, removes characters that hide text, and takes nothing from them that decides where a request goes: the host, the paths and the department all come from your settings and your own sign-in.
- During a sign-in it listens on `127.0.0.1`, on a free port, for the one answer from the approval page, and closes as soon as it has it or after 10 minutes.
- The sign-in uses OAuth with PKCE, so the code the browser carries is useless without a secret that never passes through the browser.
- If you run several copies of the server on one computer (two assistants, for example), they share the sign-in and take turns using it.
- It is meant for your own computer. On a computer that other people use at the same time, they can see the sign-in link while your browser opens, so do not sign in there.

## Development

```
npm test
```

Builds the project and runs the unit tests. They need no network and no Glassix account.
