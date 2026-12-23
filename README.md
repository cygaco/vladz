# VladZ

VladZ is a virtual co-founder and vibe-code buddy that runs inside your own Claude Code, on your own Claude subscription: it reads your repo, talks your product through with you, tells you how ready it is to launch, and makes small changes only on a branch you can undo.

## 1-Minute Install

You need Claude Code, git, and Node 22 or newer. Preview what the installer will write first (`--dry-run` changes nothing), then install with one command.

**bash (macOS, Linux, Git Bash):**

```bash
git clone https://github.com/cygaco/vladz.git
node vladz/install/install.mjs --dry-run
node vladz/install/install.mjs
```

**Windows PowerShell:**

```powershell
git clone https://github.com/cygaco/vladz.git
node vladz/install/install.mjs --dry-run
node vladz/install/install.mjs
```

Then, in your project's folder:

```bash
claude --agent vladz
```

The first thing to ask: "How ready is this to launch?" It reads your files and changes nothing. You get one score together with how much of it could be checked (for example "checked 6 of 9"), what it found and where, and what it could not check, with how to check that yourself. It finds things in files; that is not proof they work. Of your env files, it opens only files named as examples (such as .env.example) and reports key names, never values. It can check your session's folder or a folder inside it, not one reached through a link; for another folder, start a session there. It also looks for launch faults the guides on vladz.ai describe and names the guide for each: secret-looking env names with a browser prefix, env names the code reads that no example file it read lists, hardcoded local or Vercel addresses, account deletion where it saw no step that removes the sign-in, stops the billing or removes stored files, and, in SQL files under supabase/, tables without row level security and rules with an always-true condition. Only a secret-looking name with a browser prefix, or the service-role key named in browser code, changes the score (security is then 40 at most); the rest are places to check. Asked for Supabase row security files, it writes a read-only SQL inventory and a two-user test script as a job.

## Two ways to use it

- Directly: `claude --agent vladz`. VladZ is the one answering. That window has only VladZ's own tools, reading files plus its helper, so use your normal window for other work.
- Inside any session: type `@` and pick `vladz` (or type `@agent-vladz`). Your session's assistant passes your words to VladZ and relays its answer. VladZ's file asks it to start with the line "Replying as VladZ:" and then give VladZ's reply word for word.

The second way was measured once (Claude Code 2.1.334, `claude -p` in a project with VladZ installed): `@agent-vladz` in a normal session reached VladZ, VladZ answered on opus as its file asks, and the session's assistant relayed the answer. Asked which tools it has there, VladZ named only its reading tools, its helper's tools and the tool that hands its answer back to the session; that list is VladZ's own account, not read from Claude Code.

The reply line was measured five times (Claude Code 2.1.340, `claude -p` in a test project, the session on `claude-fable-5-2`, with `@vladz` and with `@agent-vladz`): each time the answer started with "Replying as VladZ:" and the rest was VladZ's reply, unchanged. It is a request to your session's assistant, not a guarantee; a window where you pick vladz from the menu, and other models, were not measured.

## What it needs

- Claude Code, signed in with your own subscription. VladZ is an agent file plus a small helper. Nothing of ours calls a model. VladZ's own code opens no network connection; it runs git and your Claude Code, and the model work goes through your own Claude Code.
- git.
- Node 22 or newer.

Tested with Claude Code 2.1.334 on Windows 11; macOS and Linux are not tested yet.

## What it writes on your machine

In your Claude config folder (`CLAUDE_CONFIG_DIR` if set, else `.claude` in your home folder):

- `agents/vladz.md`, and its install record beside it (`.vladz-install.json`), so a later run knows whether you changed the file.
- `vladz/helper/`, the small helper.
- The helper's registration with Claude Code under the name `vladz` (user scope).
- When you run jobs: `vladz/journal/` and `vladz/jobs/`.

In your repo, a branch `vladz/<job id>` for each job.

`--project <dir>` puts the agent file and helper in `<dir>/.claude` and the registration in the project's `.mcp.json` instead. Claude Code asks you once to accept it, and that file then holds the full path on your machine. If the `claude` command is not found, the files are still installed, the installer prints the registration command for you to run, and it exits with an error.

With `--project` the installer also adds a short routing block to the project's `CLAUDE.md`, between the lines `<!-- vladz:routing:start -->` and `<!-- vladz:routing:end -->`, and the project's copy of the agent file asks Claude Code to use VladZ proactively: plain requests to plan, build or change the product, or to check how ready it is to launch, are to go to VladZ without you typing its name. That is a request to Claude Code, which may or may not follow it. Measured once (Claude Code 2.1.347, `claude -p` in a test project): a plain request for a first version, with no @vladz, was handed to VladZ in 1 of 1 runs, after the session had looked at the project with four calls of its own. Your own text in `CLAUDE.md` stays as it is; `--uninstall` takes the block out, and `--no-routing` leaves the block and the request out. An install for your user writes neither. With routing on and the level at `notice`, a plain request ends with VladZ writing, and merging, without a question.

## Update and remove

**Update.** Run `git -C vladz pull`, then run the installer again. If you edited `vladz.md`, your version is first saved beside it as `vladz.md.user-<time>.bak`, and the installer prints where. The same happens to a `vladz.md` that is there without our record (one you placed yourself, or another agent named vladz), and to helper files. A server named `vladz` that you added yourself is not replaced; the installer tells you.

**Remove.** `node vladz/install/install.mjs --uninstall` (add the same `--project` if you used it). If you edited `vladz.md`, or one is there that the installer did not put there, the uninstall stops before removing anything and names the file; move it out of the agents folder, then run it again. Otherwise it removes the agent file, the helper and its registration, and names any helper file you changed and it kept. Your job history (the `vladz` folder in your Claude config folder), your `.bak` files and the job branches stay until you delete them.

Add `--permission <level>` to an install to set how much the helper does without asking you, for every project of yours, even with `--project` (see Approval; at `notice` and `auto` it asks nothing). Add `--dry-run` to any run to see what would happen without changing anything. `--help` lists every option.

## How a change works

A change is always a job:

- VladZ names what it intends and the exact files. The helper refuses files with uncommitted changes, anything outside the repo, links, `.git`, `.claude`, `.mcp.json` and git hook folders.
- The work happens on a new branch, `vladz/<job id>`. When the job finishes, only that job's files are committed, and you are put back on your branch. Your own staged and unstaged changes are not committed.
- A job never commits an env file (other than one named `.example`, `.sample` or `.template`), a database file (`*.db`, `*.sqlite` and their journal files), or a file in a folder the job's own code writes local data to, as far as the helper can tell from that code. Starting a job refuses the first two by name; finishing stops all three, commits nothing and says the way through. If a git hook of yours adds such a file to the job's commit, the commit is taken back off the job's branch (unless git cannot move that branch, which the reply then says).
- When a job changes a web app's pages, finishing it runs the readiness check first and lists its places to check (page metadata, robots, sitemap, security headers, ignore entries). The reply also counts the test files in the job.
- The finished job ends with a receipt line. Then VladZ merges it into the branch it started from, when your level allows: at `notice` and `auto` without a question, at `confirm` only with your yes (refused when nobody can answer). Only a fast-forward or a clean merge, worked out before anything is touched, with rename detection off; it never stashes your work or overwrites an ignored file of yours. A conflict, an uncommitted or untracked file of yours where the job writes, a job branch changed after the job, or a file outside its plan stops it with nothing changed. The reply gives the undo line, `git reset --keep <the branch before>`. The merge needs git 2.38 or newer; the oldest git VladZ was tested with is 2.54.

Your git hooks still run when the job commits, and they run whatever the repo holds; a merge runs your post-merge hook. Look at a job's diff before you merge or run it.

When you ask VladZ to build a whole product, its file asks it to plan a first version from the words of your request (for a paid web app: a landing page, pricing with an honest upgrade path, server storage or a plain line on why not, security headers, a few tests, a create screen, a recovery code where a secret cannot be recovered, and sample data before sign-up) and to build it as one job that names every file, up to 50. One job, because a second job starts from your branch without the first one's files. Its look is written into the file too: a logo mark drawn as SVG, the landing page served on `/`, pricing cards, payment only in the provider's test mode and labelled so (or a page saying it is not wired), a password strength bar, page titles, descriptions, Open Graph tags, canonical addresses, robots.txt and sitemap.xml, 44-pixel tap targets, 16-pixel text, 4.5:1 contrast and no sideways scroll at 375 pixels. VladZ runs inside your own Claude Code and cannot call another company's model, so these rules live in its own instructions.

## Approval

You approve the files and the intent, not the exact text. At the `notice` and `auto` levels the only check is Claude Code's own tool prompt before the start-job tool runs, and "always allow" or auto mode skips it. A job then starts under your Claude Code permission settings, which may allow it without asking; the receipt says so and does not claim you approved it. At the default level, `confirm`, the helper also asks you its own question when Claude Code can show it. In a non-interactive run (`claude -p`) that question is cancelled at once (measured with Claude Code 2.1.347: answered "cancel" about 2 ms after it was sent), so jobs are refused unless the level is `notice` or `auto`. The refusal says so and tells you how to set the level; it tells the assistants reading it not to ask again, not to make the changes another way, and not to change the level themselves. The helper does not ask about the same plan again while it runs: a changed plan, or a new session, gets a new question.

To set the level, install with `--permission notice` (or `auto`, `confirm`, `read_only`), or put this in `permission.json` in VladZ's data folder (`vladz/` in your Claude config folder, or the folder `VLADZ_DATA_DIR` names):

```json
{ "permissionLevel": "notice" }
```

The levels are `confirm` (default), `notice` and `auto` (the helper asks nothing; the only check is Claude Code's own tool prompt) and `read_only` (no new jobs). The level is yours, not a project's: it counts for every project of yours. The helper reads it when it starts; a change that asks more counts at once and stays while the helper runs, and one that asks less counts only when the helper next starts (a new session, or the helper reconnecting).

## Back office

Ask VladZ to run a job in the background. You are asked for one yes up front, with the folder, the files, the intent, the model, the effort and the full instructions the background run will follow. Then your own session gets one command to run in the background, from your session's folder. The yes works once, within 30 minutes, and the work lands on a new branch like any other job. The background run cannot start another job, plan a new one, or undo anything. It needs a live session that can show you the question; there is no other way to approve it. Afterwards ask VladZ for the result: the receipt shows the model and effort you requested, and the model the run really used as Claude Code reported it.

One limit: the approval file is checked for damage, not forgery. Your own main session can write that folder, but it can already change any file, so the approval gives it nothing new; VladZ itself has no shell or write tool and its helper refuses to write there. A background run finds the helper the same way any session in that folder does: through the per-user registration the install made, or, for a `--project` install, through the project's `.mcp.json`.

The same holds for the level file: your main session's own file tools could write it, behind your own permission prompt, and a level that asks less would count when the helper next starts (never in the helper already running). VladZ's words tell it not to; nothing else stops it.

## Undo

Ask VladZ to undo job `<job id>`. An unfinished job gets your files back; files it created are moved into the history folder, not deleted. A finished job is reverted with a new commit on its own branch. If it is already in your main line, VladZ does not touch that: it hands you the `git revert` command. It also refuses if the files changed since. A squash merge that drops the `vladz-job` line from the commit message is not recognised.

The history is in `vladz/journal/` and `vladz/jobs/` in your Claude config folder (or in the folder named by `VLADZ_DATA_DIR`). The journal lists each job; `jobs` keeps the earlier contents of changed files. Uninstalling keeps both.

## Model

The file requests `model: opus`, an alias rather than a dated id. A request is not a guarantee. We measured two one-line calls with `claude -p --agent vladz` (Claude Code 2.1.332, project install):

- default environment: the CLI reported `claude-opus-5-5`;
- with `CLAUDE_CODE_SUBAGENT_MODEL=haiku` set: it still reported `claude-opus-5-5`.

Called with `@` from a session running another model, the run's usage also listed `claude-opus-5-5` (one measurement, Claude Code 2.1.334). Not measured: a plan without opus, and a session started on a smaller model. A job's receipt line therefore says which model and effort were requested, not which model ran. Only the back office result also names the model that ran.

The file also asks for `effort: high`. `claude --help` does not document agent file fields, so we have not confirmed that your version acts on it.

## Tests

```bash
npm test
```

Both suites run offline (the installer and the helper). They use a stand-in for `claude` inside temporary folders and never touch your real Claude config folder.

## Contributing & Good First Issues

Want to help? See [CONTRIBUTING.md](CONTRIBUTING.md). Three clear `good-first-issue` paths to start with:

1. Verify macOS and Linux installer behavior with Node 22+ and document verified platforms.
2. Add static launch-readiness detectors to `helper/src/audit-launch.js` with matching tests in `helper/test/audit.test.js`.
3. Expand PostgreSQL Row-Level Security edge-case parsing in `helper/src/audit-sql.js` with new test fixtures.

## Companion Links

- **Virtual Co-Founder Overview:** [https://www.vladz.ai/virtual-cofounder](https://www.vladz.ai/virtual-cofounder)
- **Free 5-Area Launch Check:** [https://www.vladz.ai/check](https://www.vladz.ai/check)
- **Security Research Hub:** [https://www.vladz.ai/research/security](https://www.vladz.ai/research/security)
- **Independent AI Coding Benchmarks:** [https://founderbench.ai](https://founderbench.ai)

## Security & Licence

To report a security issue privately, see [SECURITY.md](SECURITY.md). Licensed under the GNU Affero General Public License v3.0, see [LICENSE](LICENSE).
