# Releasing glassix-mcp

How to publish a new version, what has to be set on npm and GitHub for it to work, and what to do when something goes wrong.

Each version comes out in three forms, from the same commit:

| Form | Where | Made by | Goes live when |
| --- | --- | --- | --- |
| npm package `glassix-mcp` | [npmjs.com/package/glassix-mcp](https://www.npmjs.com/package/glassix-mcp) | the **Publish to npm** workflow (`.github/workflows/publish-npm.yml`), when a version tag is pushed | an owner of the package approves the staged version on npmjs.com |
| Claude Desktop extension `glassix-mcp-<version>.mcpb` | the [GitHub release](https://github.com/Glassix/glassix-mcp/releases) of the tag | the **Claude Desktop extension** workflow (`.github/workflows/extension.yml`), when the release is published | the release is published |
| Claude plugin `glassix` | this repository, which is its marketplace (`.claude-plugin/marketplace.json`, the plugin in `plugin/`), and Anthropic's directory on claude.ai | nothing is built: `plugin/.claude-plugin/plugin.json` starts the npm package at the version it names | for the repository's marketplace, when the version reaches `main`; for the directory, when you point it at the new tag and its review passes |

No npm token exists anywhere: not in the repository, not in GitHub secrets, not on anyone's computer. The workflow proves who it is to npm with GitHub's OIDC token ([trusted publishing](https://docs.npmjs.com/trusted-publishers)), and npm signs a [provenance statement](https://docs.npmjs.com/generating-provenance-statements) that ties the package to the commit and the workflow run. Do not create an npm access token to get around a problem: fix the setting instead (see [Troubleshooting](#troubleshooting)).

## Who can do what

- **npm**: the package's only maintainer is the npm account `glassix.com`, which has two-factor authentication. Approving a staged version, rejecting one, and every change to the package's settings ask for its one-time password.
- **GitHub**: anyone who can push a tag to `Glassix/glassix-mcp` starts a staging run, and anyone who can publish a release there starts the extension. Nothing reaches npm users without the npm approval.

## Publish a new version

### 1. Prepare the version in a pull request

Choose the number with [semantic versioning](https://semver.org): a new tool or option is a minor version (0.7.0 → 0.8.0), a fix is a patch (0.7.0 → 0.7.1). Then, on a branch:

1. Set the version in `package.json` and `package-lock.json`:

   ```
   npm version 0.8.0 --no-git-tag-version
   ```

2. Set the same version in `manifest.json` (`"version"`), in `src/index.ts` (the server's `version`) and in `plugin/.claude-plugin/plugin.json`, twice: its `version` and the package it starts, `glassix-mcp@0.8.0` in `mcpServers.glassix.args`. `test/release.test.ts` fails when they disagree.
3. Change the version in the README's examples (`glassix-mcp@0.7.2` and `build/glassix-mcp-0.7.2.mcpb`). Search for the old number to find them all.
4. If you added, removed or renamed a tool, list it in `manifest.json`'s `tools`, with a one-line description. The tests compare the list with the tools the server registers.
5. Run the checks:

   ```
   npm test
   npm run smoke
   npm run bundle
   ```

6. Open the pull request and merge it into `main`, when you are ready to push the tag and approve the version on npm right away (steps 2 and 3).

The plugin names the npm version exactly, and the repository's marketplace follows `main`. From the merge until the npm approval, someone who installs or updates the plugin gets a version that npm does not have yet, and its server does not start. Keep that time short.

Before you tag, you can run both workflows by hand on `main` (Actions → the workflow → Run workflow). Run that way they test and build everything and publish nothing: the npm workflow ends with `npm publish --dry-run`, and the extension workflow builds and tests the extension on Windows x64 and arm64 and macOS arm64 and x64.

### 2. Push the tag

Tag the merge commit on `main` with `v` and the version:

```
git fetch origin main
git tag v0.8.0 origin/main
git push origin v0.8.0
```

The **Publish to npm** workflow starts. Its `check` job runs the tests, checks that the tag names the version in `package.json`, packs the package and starts it with `npx`. Its `publish` job then runs in the GitHub environment `npm` and runs `npm stage publish`. The end of that job's log shows:

```
npm notice stage Provenance statement published to transparency log: https://search.sigstore.dev/?logIndex=…
+ glassix-mcp@0.8.0 (staged with id …)
```

and, a few lines above, the package's `shasum`. Note it.

A staged version is not public: `npm install glassix-mcp` still gets the previous version.

### 3. Approve the staged version on npmjs.com

1. Sign in to npmjs.com as `glassix.com`.
2. Open **Staged Packages**: the account menu → Staged Packages, or `https://www.npmjs.com/settings/glassix.com/staged-packages`.
3. The new version shows **Validating** while npm's automated review runs, for a few minutes. It cannot be approved before that ends.
4. Check that its **SHASUM** is the one in the workflow's log and that **TRUSTED PUBLISHER** says GitHub Actions.
5. Click **Approve** and enter the one-time password. The version is now live, with the dist-tag `latest`.

A published version cannot be changed or published again under the same number. If something is wrong, **Reject** instead, and see [A wrong version was staged](#a-wrong-version-was-staged).

Check the result:

```
npm view glassix-mcp dist-tags
npm view glassix-mcp@0.8.0 dist.attestations.provenance.predicateType
```

The first shows `latest: '0.8.0'`, the second `https://slsa.dev/provenance/v1`. The package's page on npmjs.com shows a Provenance section that links to the workflow run.

### 4. Publish the GitHub release

```
gh release create v0.8.0 --repo Glassix/glassix-mcp --verify-tag --title "Glassix MCP connector 0.8.0" --notes-file notes.md
```

or Releases → Draft a new release → choose the tag → Publish release. Write what changed for the people who use the connector.

Publishing the release starts the **Claude Desktop extension** workflow. It builds and tests the extension on the four platforms, checks that the tag names the version, builds it again, and attaches `glassix-mcp-0.8.0.mcpb` and `glassix-mcp-0.8.0.mcpb.sha256` to the release, after a few minutes. Every platform prints the same SHA-256 in its job summary.

### 5. Check what users get

From a folder that is **not** this repository (see [Troubleshooting](#npx-glassix-mcp-says-glassix-mcp-is-not-recognized)):

```
npx -y glassix-mcp@0.8.0
```

It starts and waits for an MCP client on its input; stop it with Ctrl+C. To run the same check as the workflows against the published package, with this repository checked out at the released version and `npm ci` done, on Windows:

```
cd $env:TEMP
node <path to the repository>\scripts\smoke.mjs cmd /c npx -y glassix-mcp@0.8.0
```

It prints the number of tools and `who_am_i: Not signed in…`.

For the extension, download the `.mcpb` from the release, compare its SHA-256 with the `.sha256` file (`Get-FileHash` in PowerShell, `shasum -a 256` on macOS), and install it in Claude Desktop (Settings → Extensions, or open the file).

### 6. Update the plugin in Anthropic's directory

Once the plugin is listed in [Anthropic's directory](https://claude.ai/directory), the directory follows one tag of this repository (see [In Anthropic's directory](#in-anthropics-directory)). After the npm approval, whoever submitted the plugin opens the plugin at [claude.ai/directory/manage](https://claude.ai/directory/manage), changes **Branch or tag** on its Settings tab to the new tag, `v0.8.0`, and validates. The new version goes through the directory's checks and review before people get it.

Users of the repository's marketplace get the new version from `main` with `/plugin marketplace update glassix`, or by themselves if they turned on automatic updates.

## What has to be set up

These settings make the release work. Check them when a release fails, and set them again if the repository or the package is ever recreated.

### On npmjs.com: the package's Settings page

`https://www.npmjs.com/package/glassix-mcp/access`

- **Trusted Publisher**: GitHub Actions, organisation `Glassix`, repository `glassix-mcp`, workflow filename `publish-npm.yml`, environment `npm`. **Allowed actions**: leave "Allow npm publish" and "Allow npm dist-tag" off, so that the workflow can only stage (`npm stage publish` is always allowed). Its status is **Valid** once a publish has used it. A new trusted publisher must be used by a publish within two days, or it expires and has to be created again; so create it only when you are ready to push a tag.
- **Publishing access**: "Require two-factor authentication and disallow bypass 2fa tokens". Trusted publishing keeps working with this setting.
- **Maintainers**: `glassix.com` only.

The trusted publisher's fields cannot be edited: to change one, delete the trusted publisher and add a new one.

### On GitHub: the repository's settings

- **Environments → `npm`**: deployment branches and tags limited to the tag rule `v*.*.*`, so no branch can run the publish job. You can add required reviewers here, to approve each publish run in GitHub as well.
- **Actions → General → Workflow permissions**: "Read repository contents and packages permissions", and "Allow GitHub Actions to create and approve pull requests" off. Each job asks for the few permissions it needs in its workflow file.
- The repository must be **public**: npm cannot make a provenance statement for a private repository, and the staging fails.

### In the repository

- `package.json`: `repository.url` is exactly `git+https://github.com/Glassix/glassix-mcp.git`, and `publishConfig` is `{ "access": "public", "provenance": true }`. npm compares the URL with the repository that the OIDC token names.
- `.github/workflows/publish-npm.yml`: the file name, the `environment: npm` of the `publish` job, and its `id-token: write` permission are what the trusted publisher checks. The job installs npm 11.21.3, because `npm stage publish` needs npm 11.15.0 or later.
- The GitHub Actions are pinned by commit id. When you update one, pin the new commit id and keep the version in the comment.

### In Anthropic's directory

The plugin is submitted once, at [claude.ai/directory/manage](https://claude.ai/directory/manage): **Submit new** → **Plugin bundle**, repository `Glassix/glassix-mcp`, plugin path `plugin`, and as **Branch or tag** the tag of the latest release. Following a tag, and not `main`, means the directory never offers a plugin whose npm version has not been approved yet. The directory accepts a plugin whose server runs on the user's computer, as this one does, only from a Verified organisation: the request is made under **Help and appeals** on that page, a person at Anthropic decides it, and until then the validation of step 1 blocks the submission. Submitting needs a paid Claude plan; in a Team or Enterprise organisation, an Owner submits. The submitter's GitHub account, connected on claude.ai, needs push access to the repository.

Before submitting, check the plugin with Claude Code:

```
claude plugin validate ./plugin --strict
claude plugin validate . --strict
```

The directory's own checks are stricter. Among them: the plugin starts `npx` with `-y` and an exact version, with no `cmd /c`; the plugin folder holds only text files and images; its README has at least 40 words; no setting is a secret; and each option reaches the server under the name `CLAUDE_PLUGIN_OPTION_` and the option's key in capitals, with exactly `${user_config.<key>}` as its value, which is why the server reads those names beside its `GLASSIX_` ones. The listing's icon is `plugin/.claude-plugin/icon.png`, a square PNG of 512 to 2048 pixels; the directory takes it the first time the plugin is saved or submitted, and later changes to the file do not change the listing.

## Troubleshooting

### The `check` job fails at "The tag names the package's version"

The tag is not `v` followed by the version in `package.json` (`v0.8.0` for `0.8.0`), or it was put on a commit where the version had not been changed yet. Delete the tag and push it again on the right commit:

```
git push origin :refs/tags/v0.8.0
git tag -f v0.8.0 origin/main
git push origin v0.8.0
```

This is safe as long as nothing was staged or published for the tag.

### The `publish` job fails with 404, `ENEEDAUTH` or an OIDC error

npm did not accept the workflow as the trusted publisher. Compare, letter for letter:

- the trusted publisher's organisation, repository, workflow file name and environment on npmjs.com, with this repository's name, `.github/workflows/publish-npm.yml` and `environment: npm`;
- `repository.url` in `package.json` with the repository's address;
- the trusted publisher's status: if it is not **Valid** and more than two days old, it expired: delete it and add it again, then re-run the failed job (the run's page → Re-run failed jobs).

The job must also run on a GitHub-hosted runner and in a public repository.

### The `publish` job fails with "Provenance generation is not supported for private repositories"

The repository is private. Make it public, or the release cannot have provenance.

### The staged version stays at "Validating"

npm's automated review has not finished; it took a few minutes for 0.7.0. Wait and reload the page. If it does not finish, or ends in an error, reject the version, and stage it again by re-running the `publish` job of the run (the run's page → Re-run jobs).

### A wrong version was staged

**Reject** it on the Staged Packages page. Nothing was published. Fix the problem in a pull request, then either move the tag to the fixed commit (as above) if the version number has not been published, or raise the version and tag again.

### A wrong version was published

A published version number can never be used again. Publish a fixed version (for example 0.8.1) the normal way. Then, so that nobody installs the broken one, deprecate it from a computer, signed in as `glassix.com`:

```
npm login --auth-type=web
npm deprecate glassix-mcp@0.8.0 "Broken: use 0.8.1 or later."
npm logout
```

If the broken version is still `latest` and the fix will take time, point `latest` back to the previous version:

```
npm dist-tag add glassix-mcp@0.7.0 latest
```

Both commands ask for the one-time password. Unpublishing is possible only in the first days and under [npm's unpublish policy](https://docs.npmjs.com/policies/unpublish); deprecating is usually the better choice. Edit the GitHub release's notes too.

### The extension was not attached to the release

Open the **Claude Desktop extension** run of the release (Actions). If a job failed, fix the cause if needed and use **Re-run failed jobs**: it attaches the files when it passes. If the tag check failed, the release was made for a tag that does not name the version in `package.json`. Running the workflow by hand only checks; it never attaches.

To attach the files by hand, build them from the tag's commit on any computer:

```
git checkout v0.8.0
npm ci
npm run bundle
```

and upload `build/glassix-mcp-0.8.0.mcpb` with a `.sha256` file beside it. The same commit gives the same file with the same Node.js major version.

### `npx glassix-mcp` says "'glassix-mcp' is not recognized"

npx was run inside this repository's folder. There, `glassix-mcp` is the project itself, and npx looks for the command in the project instead of installing the package. Run it from any other folder.

### On Windows, `npx` with a full path to a `.tgz` does nothing

`npx --yes C:\…\glassix-mcp-0.8.0.tgz` exits without starting anything. Give the file as a relative path, `./glassix-mcp-0.8.0.tgz`, from its folder.

### npm warns about "tokens that bypass 2FA"

npm prints this on every publish, about access tokens in general. This release uses none, so it changes nothing here.

### The plugin's server does not start

In Claude Code, `claude mcp list` shows the server as `plugin:glassix:glassix` and says whether it connected.

- The version that `plugin.json` names is not on npm yet (`npm view glassix-mcp versions`): approve it on npmjs.com, or wait for the approval.
- Node.js 22 or later is missing on that computer: `node --version`.
- The workspace is not set: `/plugin configure glassix@glassix` in Claude Code, or `claude plugin configure glassix@glassix`, then restart Claude Code. An optional setting left empty reaches the server as its default (`glassix.com` for the base domain, nothing for the folders).

### The repository was renamed or moved

Change `repository`, `homepage` and `bugs` in `package.json`, the links in `manifest.json`, in `plugin/.claude-plugin/plugin.json` and in both READMEs, the repository in Anthropic's directory, and the trusted publisher on npmjs.com (delete and add it again with the new name). Then release a new version: until then, npm still shows the old address.
