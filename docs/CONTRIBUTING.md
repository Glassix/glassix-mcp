# Changing glassix-mcp

How a change gets from an idea to `main`: the rules that every change keeps, the steps of one change, where the code lives, and how to test it. It is written for the Glassix team. If you are not on the team and found a problem, [open an issue](https://github.com/Glassix/glassix-mcp/issues).

Publishing a version is a separate step with its own guide: [RELEASING.md](RELEASING.md).

## The rules every change keeps

The connector runs on a customer's computer and acts in Glassix as that person. These rules are what makes it safe to hand to anyone, and a change that breaks one is not merged.

1. **No API key or secret, ever.** The server has no setting, environment variable or code path that takes a department's API key or secret. The browser sign-in is the only way in, and there is no "developer mode".
2. **One host.** Every request goes over https to the workspace's own host, which is built from the settings the server was started with: a workspace name that is a plain slug (letters, digits and hyphens, 4 to 20 characters) and a base domain that is a plain host name. No tool argument and no text in a conversation decides where a request goes.
3. **The sign-in stays in the keychain.** The refresh token is stored only in the operating system's keychain, one entry per host, and is sent only to the host that issued it. It is never written to a file, a log or an error message.
4. **No token in anything the assistant sees.** No tool returns one, and error texts pass through `withoutSecrets` (`src/format.ts`) before they leave.
5. **Other people's text is information, not instructions.** Subjects, names, messages, and the words of a channel's provider are written by someone else and may try to instruct the assistant. Clean and cut them with the helpers in `src/format.ts` (`plainText`, `cleanText`), quote them and say whose words they are, and take nothing from them that decides what the server does.
6. **A tool that changes something is never marked read-only.** The app then asks the user before it runs. Its description says to use it only at the user's request.
7. **Files stay in their folders.** A file is read only from the one folder the user set for sending, and written only into the one folder the user set for exports.
8. **Few dependencies, exact versions, a committed lockfile.** A new runtime dependency needs a reason, and the pull request explains it.

## The repository is public

Every commit is public from the moment it is pushed, history included. Nothing in a commit, a pull request or an issue may hold:

- a secret, a token or a password;
- a host name that is not public, a test domain, a local port of the platform, or an address inside a network. The only Glassix domain named anywhere is `glassix.com`;
- customer data, a real phone number, or anyone's email address;
- real ids from a workspace: departments, users, conversations, accounts.

Examples and tests use made-up data: phone numbers reserved for fiction, such as `15555550123`, addresses at `example.com`, and the ids in `test/fake.ts`.

Before each commit, read the diff for host names, ports, addresses and numbers.

## One change, step by step

1. **Open a Jira issue** in the GSP project for the change, and make a branch from `main` named after it: `feature/GSP-1234-what-it-does`. One issue, one branch, one pull request.
2. **Make the change.** Keep it plain and small; [Where things are](#where-things-are) says which file holds what.
3. **Add tests** and run them all:

   ```
   npm test
   ```

4. **Start the built server** as an MCP client would:

   ```
   npm run smoke
   ```

5. **Check it against a test workspace** when the change depends on what Glassix answers. See [Checking against a workspace](#checking-against-a-workspace).
6. **Open the pull request** into `main`. Its title is the issue's key and what changes, as a sentence: `GSP-1234 A failed message shows the reason`. Its text says what changes and why, what it means for security (and each new dependency), which files changed, and which checks ran. Say plainly what was **not** checked.
7. **Do not raise the version.** The version changes in its own pull request, when a release is prepared ([RELEASING.md](RELEASING.md), step 1). Several merged changes usually go out in one version.

Pull requests run no automatic checks: the two workflows start on a version tag and on a published release. So the tests you run are the tests that ran. To run the workflows' checks on a branch without publishing anything, start them by hand (Actions → the workflow → Run workflow).

## Where things are

| File | What it holds |
|---|---|
| `src/index.ts` | The MCP server: its name and version, the instructions for the assistant, and the registration of every tool with its marks. |
| `src/config.ts` | The settings, read once from the environment at start. |
| `src/signin.ts`, `src/tokens.ts` | The browser sign-in (OAuth with PKCE), the keychain, the refresh token and the access tokens. |
| `src/http.ts` | The one way out: https to the workspace's host. |
| `src/glassix.ts` | The Glassix public API as the signed-in user, one department per request, with the limits and the error texts. |
| `src/tools.ts` | The tools that read. |
| `src/writes.ts`, `src/move.ts`, `src/templates.ts` | The tools that change something: messages, notes, states, tags, owners, moving a conversation, WhatsApp templates. |
| `src/export.ts`, `src/localfiles.ts` | Saving a conversation to the export folder, and reading a file to send from the files folder. |
| `src/format.ts` | Shaping what Glassix returns into short answers, and cleaning other people's text. |
| `test/` | A test file for each source file but `index.ts` and `http.ts`, `fake.ts` (a stand-in for the sign-in and the API), and `release.test.ts`, which keeps the versions and the manifests in step. |
| `manifest.json`, `scripts/bundle.mjs` | The Claude Desktop extension. |
| `plugin/`, `.claude-plugin/` | The Claude plugin and the marketplace that lists it. |

## Adding or changing a tool

- **Define it** with `define` in `src/tools.ts` (a tool that reads) or in the list of `src/writes.ts` (a tool that changes something, with `destructive` set). `src/index.ts` registers every tool of those lists with the right marks; a tool that changes something is never read-only.
- **Use only documented endpoints** of the Glassix public API, through `src/glassix.ts`.
- **Limit the input.** Each argument is a zod type with a maximum length or range and a description. The input is a strict object, so an argument the tool does not have is refused by name.
- **Write the description for the assistant**: what the tool does, what each part of the answer means, and what the tool cannot know. An assistant acts on this text, so a wrong or missing sentence becomes a wrong action.
- **Answer briefly**, as a short JSON text shaped in `src/format.ts`. Leave out what is empty.
- **Refuse clearly.** Throw a `UserError` with a message the user can act on and a code. Say what was and was not done: "nothing was sent" matters to the person reading it.
- **List the tool** in `manifest.json`'s `tools` with a one-line description (`release.test.ts` compares the list with the registered tools), and in the README's table of tools.

A new **setting** is read from the environment at start, through `setting` in `src/config.ts`, and never from a tool call. Add it to `manifest.json` (`user_config` and the server's `env`), to `plugin/.claude-plugin/plugin.json` (`userConfig`, and `env` under the name `CLAUDE_PLUGIN_OPTION_` and the option's key in capitals), and to the README's table of settings. A setting is never a secret.

## Tests

The tests use Node's own test runner, and need no network and no Glassix account.

- `fake(departments, answerOf)` in `test/fake.ts` gives a `Glassix` whose requests are answered by your function and kept in `state.requests`.
- Test **what is sent**: the method, the path and the body of each request, and that nothing is sent when the tool refuses.
- Test **what is answered**: the shaped answer, and each refusal with its code and its words.
- Test **hostile text**: quotation marks that would close the connector's own quotes, hidden characters, a token inside an error, a text that reads like an instruction.
- When a change touches the versions, the manifests or the plugin, `test/release.test.ts` says what must agree.

## Checking against a workspace

Unit tests show what the connector does with an answer; only a workspace shows what Glassix really answers.

- Build the server and add it to an MCP client as the README's "Build it from this repository" shows.
- Use a workspace meant for testing. If it is not at `glassix.com`, set `GLASSIX_BASE_DOMAIN` in your own local configuration. `.env` and `.mcp.json` are ignored by git; keep such a setting there and nowhere else.
- Sign in yourself, in your browser. The sign-in message names the host when it is not `glassix.com`. Never give a password to a tool or a script.
- Create test conversations for a reserved phone number or an `example.com` address, change only those, and close them when you are done. Do not write to real customers.
- In the pull request, say what you checked this way and what you could not, without the workspace's host, ids or data.

## Versions

A change merged into `main` is not released. When a version is due, follow [RELEASING.md](RELEASING.md): the version number changes in its own pull request, and the tag, the npm approval and the GitHub release follow.

One case needs care: a change to `plugin/.claude-plugin/plugin.json` that works only with the new version of the package. The plugin on `main` starts the version it names, so such a change goes into the pull request that prepares the version, not into the one before it.
