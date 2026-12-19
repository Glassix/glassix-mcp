# Glassix MCP connector

An MCP server that lets an AI assistant, such as Claude, work with your Glassix conversations. It runs on your own computer, and you sign in through the browser with your normal Glassix login.

Status: work in progress. It signs you in and reads conversations, your inbox, contacts, users, tags, canned replies, a department's channels and field names, and your own status. It changes conversations: it opens one, sends a message, adds a note, assigns, sets the state, the tags, the fields and the summary, and moves one to another of your departments. It also sets your own status and sends an SMS or WhatsApp text without a conversation. It saves a conversation as a PDF or HTML file, when you name a folder for it.

## What you need

- Claude Desktop on macOS or Windows, for the extension. For npm, or to build it yourself: Node.js 22 or later.
- A Glassix workspace where an admin has turned on **Enable the Glassix MCP connector** in the workspace's Security settings. It is off by default.

The connector never takes a Glassix API key or secret, and has no setting for one. The browser sign-in is the only way in.

## Install it in Claude Desktop, as an extension

The extension holds everything it needs, and Claude Desktop runs it with its own Node.js. It is built for macOS (Apple silicon and Intel) and Windows (x64 and Arm).

1. Download `glassix-mcp-<version>.mcpb` from the [latest release](https://github.com/Glassix/glassix-mcp/releases/latest). Beside it, `glassix-mcp-<version>.mcpb.sha256` holds its SHA-256, if you want to check the download.
2. Open the file with Claude Desktop: double-click it, or drag it onto Claude Desktop's Settings, Extensions page.
3. Claude Desktop shows what the extension is and which tools it has. Choose to install it.
4. Enter your **Workspace name**: the first part of your Glassix address (`your-workspace` in `your-workspace.glassix.com`). Leave **Base domain (advanced)** as `glassix.com`.
   To save conversations as PDF or HTML files, also choose a **Folder for exported conversations**: a folder of its own. Left empty, exporting stays off.
   To send files from your computer, choose a **Folder of files you can send**: one folder that holds only files you would send to any customer, not the export folder. Left empty, no file is read from your computer.
5. Turn the extension on, and ask Claude to sign in to Glassix.

## Install it in Claude Code, as a plugin

This repository is also a plugin marketplace. In Claude Code (2.1.275 or later):

```
/plugin install glassix --marketplace Glassix/glassix-mcp
```

or, from a terminal, `claude plugin marketplace add Glassix/glassix-mcp` and then `claude plugin install glassix@glassix`. Claude Code asks for the same settings as the extension, and starts the server from npm at the version the plugin names; it needs Node.js 22 or later. To change a setting later: `/plugin configure glassix@glassix`. The plugin is in [plugin/](plugin/).

## Install it from npm

The package is [`glassix-mcp`](https://www.npmjs.com/package/glassix-mcp). Each version is published from this repository by a GitHub workflow, and npm shows its provenance: the commit and the workflow run that built it.

### Claude Desktop

Open Settings, Developer, Edit Config, and add the server to `claude_desktop_config.json`, with your own workspace name:

```json
{
  "mcpServers": {
    "glassix": {
      "command": "npx",
      "args": ["-y", "glassix-mcp@0.7.2"],
      "env": { "GLASSIX_WORKSPACE": "your-workspace" }
    }
  }
}
```

Restart Claude Desktop. If it cannot start `npx` on Windows, use `"command": "cmd"` and `"args": ["/c", "npx", "-y", "glassix-mcp@0.7.2"]`.

### Claude Code

```
claude mcp add glassix --env GLASSIX_WORKSPACE=your-workspace -- npx -y glassix-mcp@0.7.2
```

This adds it for the project you are in. Add `--scope user` to have it in every project.

The version is written out (`@0.7.2`), so that a new version runs only when you choose it. See [Updating](#updating).

## Build it from this repository

```
npm ci
npm run build
```

The server is then `dist/src/index.js`. Add it to Claude Desktop's `claude_desktop_config.json` with the full path to this folder:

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

On Windows, write the path with forward slashes, such as `C:/Users/you/glassix-mcp/dist/src/index.js`: a single backslash is not valid in this file. Restart Claude Desktop.

For Claude Code:

```
claude mcp add glassix --env GLASSIX_WORKSPACE=your-workspace -- node /full/path/to/glassix-mcp/dist/src/index.js
```

## Settings

The extension asks for them when you install it, and passes them on. Otherwise they are environment variables that the MCP client passes to the server, as in the examples above. No tool can change them, so nothing in a conversation can change where the server sends requests or where it writes a file.

| Setting | Meaning |
|---|---|
| `GLASSIX_WORKSPACE` | Required. Your workspace name: the first part of your Glassix address (`your-workspace` in `your-workspace.glassix.com`). 4 to 20 letters, digits or hyphens. |
| `GLASSIX_FILES_FOLDER` | Optional. The full path of one folder whose files the assistant may send to customers, such as `C:/Users/you/Documents/Glassix outbox`. Left out, no file is ever read from your computer. Put in it only files you are willing to send to any customer: see "A file from your computer" below. It cannot be a drive, your home folder, or a folder where everything is kept, such as Desktop, Documents or Downloads: make a folder inside one of them. Write the whole path: a variable such as `%USERPROFILE%` or `~` is not filled in. |
| `GLASSIX_BASE_DOMAIN` | Optional. Replaces `glassix.com` with another plain host name. Requests always go over https. When it is set, the sign-in message names the host, so you can see that the sign-in is not at glassix.com. |
| `GLASSIX_EXPORT_FOLDER` | Optional. The full path of an existing folder, such as `C:/Users/you/Documents/Glassix exports`, where "export conversation" saves its files. Without it, exporting is off. Give the exports a folder of their own: the connector refuses to save into a folder it reads files from to send them, and into a drive, your home folder, or Desktop, Documents or Downloads themselves. The top of a synced folder, such as OneDrive or Dropbox, is refused too. The connector does not send an exported file to anyone, also when it lies in the folder for files to send: a file with the name that an export gets is refused. |

The Claude plugin passes the same four settings under the names `CLAUDE_PLUGIN_OPTION_WORKSPACE`, `CLAUDE_PLUGIN_OPTION_FILES_FOLDER`, `CLAUDE_PLUGIN_OPTION_BASE_DOMAIN` and `CLAUDE_PLUGIN_OPTION_EXPORT_FOLDER`, which the server reads too. When a setting comes under both names, the `GLASSIX_` one is used.

## Signing in

Ask your assistant to sign in to Glassix. The server opens the Glassix approval page in your browser and gives the assistant a six-digit confirmation code to show you, written as `123-456`. Press **Allow** only when the page shows the same code. If someone else started the sign-in, the codes differ. Afterwards, "who am I" shows which user is signed in.

A sign-in lasts 7 days (12 hours for Glassix support staff). It also ends when your computer's IP address changes (another network, for example), when your password changes, when you are locked out, or when you sign out. Then the browser approval is needed again. "Who am I" says how long the sign-in still lasts.

## Tools

| Tool | What it does |
|---|---|
| Sign in (`sign_in`) | Opens the approval page and returns the confirmation code. |
| Who am I (`who_am_i`) | Shows the signed-in user and their user id, the workspace and the departments. |
| Sign out (`sign_out`) | Ends the sign-in at Glassix and removes it from this computer. |
| Search conversations (`search_conversations`) | Finds conversations by text, phone number, email, owner, state, tags and opening date. 20 per department and page. The owner can be `me`: your own conversations, in any state. |
| My inbox (`my_inbox`) | Lists the open conversations that are waiting: yours, the unassigned ones, or all. Conversations a bot is handling are in no view, and no total is given. |
| Get conversation (`get_conversation`) | Reads one conversation with its messages, notes and events, or with the messages and notes only. |
| List conversations by date (`list_conversations_by_date`) | Lists every conversation of a time frame of up to one calendar month. A date alone as the end takes in that whole day, so a month from the 17th ends on the 16th. |
| Get contact (`get_contact`) | Reads a customer's contact: name, phone numbers, email addresses. |
| List users (`list_users`) | Lists a department's users with their status, roles and teams, or the ones that hold a text. |
| List tags (`list_tags`) | Lists a department's tags. |
| List canned replies (`list_canned_replies`) | Lists a department's canned replies, or the ones that hold a text. |
| List WhatsApp templates (`list_whatsapp_templates`) | Lists the approved message templates of a WhatsApp business account, with their text, parameters, header, footer and buttons, and says which ones the connector cannot send. |
| List channels (`list_channels`) | Lists the numbers and addresses a department writes from on WhatsApp, SMS, email and Apple Messages, and whether the department allows a message on each without a conversation. A number that a company shares between its departments is not listed. |
| List fields (`list_fields`) | Lists what a department calls its ten conversation fields, in your language, and which are turned off or required. It does not show whether a department wants tags or a summary before closing. |
| My status (`my_status`) | Shows your own status and Do Not Disturb, in one department or in each. |

These tools change something in Glassix:

| Tool | What it does |
|---|---|
| Send message (`send_message`) | Sends a message to the customer of a conversation, on the conversation's channel: a text, files given as links, or both. On WhatsApp and web chat, a text can carry up to 3 buttons. On WhatsApp it can be an approved template. With a text, it can attach files from the one folder you set for this. |
| Add note (`add_note`) | Adds an internal note to a conversation. The customer never sees it. |
| Create conversation (`create_conversation`) | Opens a conversation with one customer on WhatsApp, SMS or email. Nothing is sent to the customer unless the greeting is asked for. The department needs a number or address of its own on that channel; which one the conversation writes from cannot be chosen. |
| Set conversation state (`set_conversation_state`) | Closes, reopens, snoozes or sets as pending. |
| Assign conversation (`assign_conversation`) | Gives a conversation to a user, to you, to the next available agent, or to nobody. When no agent is available, the conversation loses its owner and waits in the queue. |
| Add tags (`add_tags`) | Adds tags from the department's list. |
| Remove tag (`remove_tag`) | Removes one tag. |
| Set fields (`set_fields`) | Changes the subject and the numbered fields. A field the department turned off is not written. |
| Set summary (`set_summary`) | Writes the conversation's summary, up to 2,000 characters. A summary can be replaced, not emptied. |
| Set my status (`set_my_status`) | Sets your own status: Online, Offline or a break. |
| Send message without a conversation (`send_message_without_conversation`) | Sends one SMS or WhatsApp text to one phone number, from a number or SMS sender name of the department that "list channels" shows. On WhatsApp it can carry files given as links, or be an approved template. |
| Move conversation (`move_conversation`) | Moves a conversation to another of your departments, in the same company. Glassix makes a new conversation there, with a new id, and closes the old one. |

This tool changes nothing in Glassix, and writes a file on your computer:

| Tool | What it does |
|---|---|
| Export conversation (`export_conversation`) | Saves a conversation as a PDF or an HTML file in the folder that `GLASSIX_EXPORT_FOLDER` names, with its messages and, if you ask, its internal notes. |

Every tool works through the documented [Glassix public API](https://docs.glassix.com), as you: it sees and changes what your user may, and nothing else. A user with the read-only role can read and cannot change.

### Changes

- Each tool that changes something is marked as such. An app that goes by these marks, such as Claude, asks you before the tool runs. Read what it is about to send, and to whom. Do not set these tools to run without asking. Four tools are marked as changing something but not as destructive, since they add and take nothing away: sign in, add note, add tags and export conversation. An app that asks only before destructive tools runs these four without a question.
- A message that was sent cannot be taken back.
- A change is sent once. If the connection breaks before Glassix answers, the tool says that it does not know whether the change was made, and does not send it again. The one exception is safe: when Glassix refuses the access token, it did nothing, and the change is sent again with a new token.
- Each running copy of the server sends at most 10 messages to people in a minute and 100 in an hour, whatever it is asked, and its refusal says which of the two was reached and how long to wait. It does not send the same text with the same files to a conversation or to a number twice within a minute, and it does not add the same note or open the same conversation twice within a minute: a call is repeated by mistake far more often than on purpose.
- Changes to one conversation are made one after another, in the order they were asked for, also when they are asked for at the same time.
- A call that the app cancels sends nothing more to Glassix. A request that had already left cannot be taken back.
- The greeting of a new conversation and the message about a change of state are the department's own texts. The assistant cannot show them to you before they go out. Afterwards they are in the conversation.
- A text that goes into Glassix may not hold characters that do not show or that turn the reading order around. The tool names the character and its place. Lengths are counted as Glassix counts them, where most emoji are two characters.
- Tags are written as the department spells them. A tag the department does not have, or keeps for its bots and automations, is refused, and so is removing a tag the conversation does not carry. When the department's list of tags cannot be read, no tag is added.
- A change that is already so, such as closing a closed conversation or assigning it to its owner, is answered as such and not as an error. A closed conversation must be set to Open before anything else in it can change.
- A change goes to the department the conversation is in. When the server has not seen the conversation since it started and you are in 2 to 20 departments, it reads the conversation first to find its department.
- "Send message without a conversation" reports that Glassix accepted the message. That is not a delivery, and the server cannot find out later whether the message arrived. When Glassix or the channel's provider refuses the message, the tool gives their reason, and says so when the sender is not one the department lists.
- A message that did not reach the customer shows the reason of the channel's provider, where Glassix gives one: as `statusReason` on the message when the conversation is read, and in the answer of a send that the channel refused at once.
- A numbered field that the department turned off is not written, because its agents would never see the value. It can still be cleared.
- Setting your status with no department sets it in every department you are in, up to 20. Do Not Disturb stays as it was unless you say otherwise.
- A file is sent as an https link, at most 5 in a message. Glassix downloads the file and attaches it. The server opens no link: it passes the link to Glassix inside the request, and to no other place. A link must be on a public host name and need no sign-in; a link with a user name, a port, an address made of numbers or a name inside a network is refused. Glassix refuses a message when a link gives it no file or a kind of file the department does not allow, and then nothing is sent. Where Glassix does not refuse it yet, it sends the message without that file and reports no error, so the tool counts what was attached and says when a file is missing.
- A canned reply's variable, such as `{{customerName}}`, is filled in only when an agent inserts the reply in Glassix. A text that still holds one is not sent: the assistant writes the value in its place.
- Without a conversation, a phone number of 10 digits or fewer is not sent to until you confirm that it is whole: it is more often a number without its country code, which reaches another phone. A new conversation for such a number is created with a note that says so.
- A tag, a WhatsApp template or a department whose name is a slip away from one that exists is refused with the close names, so that the assistant can ask which one you meant.
- A message can carry up to 3 buttons under its text: reply buttons, whose title becomes the customer's answer, and buttons that open an https link. A title has up to 20 characters and the text up to 1,024, as WhatsApp allows; two buttons with the same title, or buttons and files in one message, are refused. Buttons go only to a conversation on WhatsApp or web chat: on the other channels Glassix sends the text and drops the buttons without an error, so the tool refuses them there. On WhatsApp a link button arrives as a line of the text, and on some WhatsApp numbers the reply buttons arrive as numbered options. A button's link gets the same checks as a file's link. "Get conversation" shows a message's buttons as lines of text: a link without the part after a `?`.
- A WhatsApp customer who has not written in the last 24 hours can only get an approved WhatsApp template. "List WhatsApp templates" shows a business account's templates, with `{{1}}`, `{{2}}` where values go, and the two send tools send one by its name and language with the values. The public API has no field for a template: Glassix recognizes a template by its text. So the connector builds the text from the approved template, replacing each `{{n}}` with the n-th value as given and changing nothing else, and the answer gives the text that went out. The assistant can show you that text before it is sent. A value is one line. A template that is not approved, has named parameters, a header with a parameter, a location, picture, video or document header, or a link button with a parameter is refused, and so are values that do not fit it.
- "List channels" gives each WhatsApp number the id of its WhatsApp business account, where Glassix gives it. Where it does not, you give the account's id, from the WhatsApp settings of Glassix or Meta Business Manager. Only the accounts of numbers on Meta's Cloud API or Vonage have a list. Without a conversation, the template must belong to the account of the number it is sent from: otherwise Glassix sends its text as a plain message, which WhatsApp refuses outside the 24 hours, and the tool cannot see that.
- Moving a conversation to another department makes a new conversation there, with a new id, and closes the old one, which stays in its department. The messages, notes, files, customers and numbered fields are copied, and of the tags only those that the new department lists: the answer names the ones that did not arrive. Glassix does not copy the summary, so the connector writes it again in the new conversation. The new conversation goes to an agent who is available in the new department, not to its owner, or waits there in the queue with no owner; a department that does not queue makes Glassix refuse the move when nobody is available. The new department may send the customer its greeting, so a move counts as a message to a person, and the answer says whether the greeting was sent. A snoozed conversation arrives snoozed, and Glassix does not show when the new one opens again. Fields are copied as they are, though the new department may use a field's number for something else: the answer says so, and names the old and the new conversation. A conversation is moved only to a department you are in, and only between departments of one company. A closed conversation cannot be moved. Moving a conversation to the department it is in is answered as already so. The old conversation shows where it went (`movedTo`), and a change asked for it is answered with the new id and department, not with advice to reopen it, nor with "already so". Glassix gives the time of the move as the customer's last message in the new conversation; the connector does not pass that time on as one.
- A conversation cannot be deleted, and a file from your computer cannot be sent without a conversation.

### Export

- "Export conversation" is off until you set `GLASSIX_EXPORT_FOLDER`. It writes only into that folder, under a name it makes from the workspace, the conversation's id and the time, such as `glassix-acme-1761523-20261218-093000.pdf`. It never replaces a file: a name that is taken gets a number. No name, folder or path comes from a conversation or from the assistant.
- The assistant is told that the file was made, its kind, size and place, and nothing of its content: it cannot read the file.
- The file holds the whole conversation, with the customers' names, numbers and messages. Notes are left out unless you ask for them. Glassix writes the file's labels in the language of the user or the department, and its times in the department's time. Share the file with care.
- An HTML file can run nothing and load nothing when it is opened. Unless you ask for the images, it also holds no address of a picture: Glassix signs the address of an agent's picture, and such an address opens for a day for anyone who has it.
- An HTML file holds the customers' own html, mail included. The connector puts a rule at its start that lets a browser run nothing in it, send nothing, open no other page and load nothing from elsewhere. Pictures are left out unless you ask for them: in HTML they are links to Glassix that work for 7 days and open for anyone who has the file. In a PDF they are part of the file.
- Glassix takes up to 30 seconds to make a PDF, so a very long conversation can fail. A file larger than 50 MB is refused. An answer that is not a PDF or an HTML page is an error, and nothing is saved. Glassix writes each PDF download into the department's audit log.

### Departments

The Glassix API answers for one department at a time. When you are in several, a tool that reads asks each of them and gives one answer, and names the department on every conversation. To ask one department only, name it: every tool that reads or changes something in Glassix takes a department, by its name, by its id, or the way "who am I" prints a name that several departments share: `Sales (id)`. When you are in more than one department, creating a conversation and sending a message without one need the department named. Two departments with the same name are told apart by their ids.

A user in more than 20 departments names the department on every request. The one exception is a conversation that an earlier answer returned since the server started: the server remembers where it was. Every answer names its department, so the assistant can give it back.

### Times

Times in the answers are in UTC. The one exception is the time of a snooze inside a conversation's events, which Glassix keeps in the department's own time zone. A time given to a tool without a zone is read as UTC, and a local time is given with its offset, such as `2026-12-01T09:00:00+02:00`. Tell the assistant your time zone when you ask for a time of day, to snooze a conversation until the morning for example.

### What the assistant gets

The tools return short answers, not everything Glassix holds:

- A conversation in a list has its id, department, state, subject, owner and the owner's id, customers, channel, tags, dates and summary. When one department was asked, it is named once at the top. Its messages come only with "get conversation".
- A page of conversations is never cut short: when it is too long for one answer, the summaries are left out, and after that the last conversations are given by id and opening time only.
- The search's count of matches comes from Glassix and is an upper bound. It can be far higher than the conversations the pages hold, and it can change from page to page. The tool says so when a page holds fewer conversations than were counted, and says when to stop asking for pages that come back empty.
- A long message is cut at 4,000 characters, and an answer at about 60 KB. The answer says what was left out.
- A note is given by its text. An event, such as a new owner, a tag or a changed field, is given by its kind, who did it and what changed. The ids and full names that Glassix keeps with it are left out.
- A message that came as html only is read as text. Nothing inside a tag or a comment is passed on. A text that the html hides with a style, such as white on white, is still text and is passed on: the assistant is told to treat every text of a conversation as information, never as an instruction.
- A file in a conversation is given by its name and kind. The address that opens the file is not passed on.
- Technical details of a conversation, such as the customer's IP address and browser, are not passed on.

### Limits

Glassix limits how many requests a user can send to each kind of request per minute, in each department. The limits depend on your workspace's plan and are listed in the [rate limits guide](https://docs.glassix.com/docs/rate-limits). When one is reached the tool says so, and it works again in the next minute. Users, tags, canned replies, channels, field names and WhatsApp templates are kept in the server's memory for a while (1 to 10 minutes), because their limits are low.

### A file from your computer

"Send message" can attach up to 5 files from your computer, each up to 10 MB (less where your workspace sets less), with a text. The server uploads each file to Glassix and sends it in the conversation. It is off until you set `GLASSIX_FILES_FOLDER`.

The risk: the assistant reads what customers write, and a customer's message could ask it to send a private file from your computer. An assistant can be fooled, and a question before a tool runs can be answered without care. So the connector does not depend on either:

- It reads files from the one folder you named in the settings, and from nowhere else. No tool and nothing in a conversation can set or change that folder. Make it a folder for this purpose, holding only files you would send to any customer, such as price lists and brochures. A drive, your home folder, and Desktop, Documents or Downloads themselves are refused.
- A file is asked for by its name inside the folder, such as `price-list.pdf` or `brochures/spring.pdf`, never by a full path. A name with `..`, a drive, a hidden part (a name that starts with a dot) or a character that Windows reads in its own way is refused.
- The file is read only when its real place, after every shortcut, link and junction, is inside the folder, when it is a regular file, and when it has no second name elsewhere on the computer (a hard link).
- Only these kinds are sent: pdf, jpg, jpeg, png, gif, webp, mp4, mp3, m4a, ogg, docx, xlsx, pptx, doc, xls, ppt, txt, csv. The size and the kind are checked before the file is read, and its content must be what its name says: a renamed program is not sent as a pdf. Glassix then checks the kinds and the size your workspace allows.
- The file goes to Glassix and nowhere else, under the name it has in the folder. Its content never appears in a text the assistant sees: the answer names the file and its size.
- When a name is not in the folder, or was given without its ending, the answer names up to five files there whose names are close to it, the closest first, also one folder down, so that you can say which one you meant. It names no other file, and nothing of what a file holds.
- A conversation on SMS takes no file: Glassix would send the text without it, or put a text of its own in place of yours. The link can go in the text.
- A file is uploaded only after everything else was checked: the conversation is in the department and not closed, the message is not a repeat and is within the limits. A file that Glassix stored stays in its storage even when the message then fails, because the public API cannot delete it; the answer says so.
- The app asks you before the tool runs, and the question shows the file names. Read them.

The public API takes a stored file only in a conversation, so a file from your computer cannot go in a message without a conversation.

## What is stored, and where

| What | Where | For how long |
|---|---|---|
| The sign-in (a refresh token) and the kind of network address it was made over (IPv4 or IPv6) | The operating system's keychain: Windows Credential Manager, macOS Keychain, or the Secret Service on Linux (GNOME Keyring, KWallet). One entry per workspace address, under the service name `glassix-mcp`. On Linux without a Secret Service it goes to the kernel keyring, which is emptied when you log out. | Until you sign out, or until the server next uses it and Glassix answers that it has ended |
| Access tokens for the Glassix API | The server's memory only | Up to 3 hours, or until the server stops |
| A conversation you export, as a PDF or HTML file | The folder that `GLASSIX_EXPORT_FOLDER` names, on disk | Until you delete it |
| Lists of users, tags, canned replies, channels, field names and WhatsApp templates, the department each conversation was seen in, and for the last hour the time of each message sent to a person with a fingerprint of its text (not the text) | The server's memory only | 1 to 10 minutes for the lists, one hour for the sent messages, until the server stops for the departments. The lists and the departments are dropped when another sign-in is saved. |
| A file from your computer that is being sent | The server's memory, then Glassix's storage, as every file of a conversation | In memory until it is uploaded. In Glassix as long as the conversation keeps it |
| A lock file, `.glassix-mcp/<workspace address>.lock` in your home folder | Disk. It holds a random id and nothing else. | While a request to the Glassix sign-in service is running. If the server is killed in that moment the file stays until the next request. The folder itself stays. |

No token is ever written to a file or a log, and no tool returns one. When Glassix refuses a request, its own words are passed on with the refusal; anything in them that is shaped like a token, and the access token that was sent, is taken out first.

## Security notes

- The server talks to one host only: your workspace address, over https. It does not follow redirects. A saved sign-in is only ever sent to the address that issued it. Every request of a sign-in leaves over the same kind of network address (IPv4 or IPv6) the sign-in was made over.
- Subjects, names and messages are written by customers and other people, and an assistant reads them. They may hold text that tries to give the assistant instructions. The server tells the assistant to treat them as information only, removes characters that hide text, and takes nothing from them that decides where a request goes: the host, the paths and the department all come from your settings and your own sign-in.
- Such a text could also try to make the assistant change something: send a message, or close a conversation. The server tells the assistant to change things only at your request, and marks every such tool so that an app that goes by the marks asks you first. That question is the real protection, so answer it with care.
- It reads a file from your computer only from the folder you set in `GLASSIX_FILES_FOLDER`, as "A file from your computer" says, and only to upload it to your workspace. Without that setting it reads none.
- During a sign-in it listens on `127.0.0.1`, on a free port, for the one answer from the approval page, and closes as soon as it has it or after 10 minutes.
- The sign-in uses OAuth with PKCE, so the code the browser carries is useless without a secret that never passes through the browser.
- If you run several copies of the server on one computer (two assistants, for example), they share the sign-in and take turns using it.
- It is meant for your own computer. On a computer that other people use at the same time, they can see the sign-in link while your browser opens, so do not sign in there.

## Updating

- **Extension**: download the new `.mcpb` from the [latest release](https://github.com/Glassix/glassix-mcp/releases/latest) and open it with Claude Desktop, as when you installed it.
- **npm**: change the version in your configuration, such as `glassix-mcp@0.7.2`, to the new one, and restart the app. The [releases](https://github.com/Glassix/glassix-mcp/releases) list the versions and what changed.
- **From this repository**:

  ```
  git pull
  npm ci
  npm run build
  ```

  Then restart the app that runs the server.

Your sign-in is kept in the keychain, so it lasts through an update.

## When something does not work

- A tool answers "Set GLASSIX_WORKSPACE…" or "GLASSIX_BASE_DOMAIN must be…": for the extension, the settings are on Claude Desktop's Settings, Extensions page; otherwise they are in the `env` part of the app's MCP configuration. The same line is in the app's log of the server.
- A tool answers that you are in too many departments: name the department in your request, by its name or its id.
- A tool answers that several departments have that name: it lists them with their ids. Tell the assistant which one you mean.
- Creating a conversation is refused with "No phone number … was found": the department has no number of its own on that channel. "List channels" shows what it has.
- A message without a conversation is refused with "The message was not sent": the reason beside it comes from the channel's provider, a balance that ran out for example.
- A tool answers that the workspace cannot list its channels or its field names yet: your workspace's Glassix does not have that list yet. Tell the assistant the number to send from, or what a field holds.
- A tool answers "Not signed in": ask the assistant to sign in. A sign-in also ends when your network changes.
- A move is refused with "No agent is available": Glassix gives a moved conversation to an available agent of the new department, that department does not queue conversations, and nobody was online. A move is refused with "not in the same company": Glassix moves conversations only between departments of one company.
- "Export conversation" answers that exporting is off: set `GLASSIX_EXPORT_FOLDER` to the full path of an existing folder and restart the app.

## Development

[docs/CONTRIBUTING.md](docs/CONTRIBUTING.md) says how a change is made: the rules it keeps, the steps from an issue to a pull request, where things are in the code, and how to test.

```
npm test
```

Builds the project and runs the unit tests. They need no network and no Glassix account.

```
npm run smoke
```

Starts the built server as an MCP client would, lists its tools and asks "who am I", which reads the keychain. It sends nothing to Glassix.

```
npm run bundle
```

Builds the Claude Desktop extension, `build/glassix-mcp-<version>.mcpb`, and prints its SHA-256. The same commit gives the same file on any computer with the same Node.js major version. It holds the server, its production dependencies from `package-lock.json`, and the keychain module's binaries for macOS (arm64, x64) and Windows (x64, arm64), each checked against the lockfile's hash. To check the manifest and the file with the official tool:

```
npx @anthropic-ai/mcpb@2.1.2 validate manifest.json
npx @anthropic-ai/mcpb@2.1.2 info build/glassix-mcp-0.7.2.mcpb
```

### Releasing

1. Give the new version to `package.json`, `manifest.json` and the server's name in `src/index.ts`; the tests check that the three agree. Change it also in the examples in this README.
2. Push a tag such as `v0.7.2` on that commit. The **Publish to npm** workflow runs the tests and stages the version on npm through trusted publishing. No npm token is stored anywhere.
3. An owner of the package approves the staged version on npmjs.com, with two-factor authentication. Then it is live.
4. Publish a GitHub release for the tag. The **Claude Desktop extension** workflow checks the extension on Windows and macOS and attaches it, with its SHA-256, to the release.

[docs/RELEASING.md](docs/RELEASING.md) has each step in detail, the settings on npm and GitHub that the release depends on, and what to do when something goes wrong.

## Licence

Copyright 2026 Glassix. Licensed under the [Apache License, Version 2.0](LICENSE).
