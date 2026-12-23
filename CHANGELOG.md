# Changelog

## 0.9.1

- Added standardized `SECURITY.md` (GitHub Private Vulnerability Reporting, Responsible Disclosure policy, 48-hour acknowledgement target, and good-faith safe harbor).
- Added `CONTRIBUTING.md` with three `good-first-issue` contribution paths and offline verification instructions.
- Fixed the installer version-parity test so `npm test` passes cleanly inside standalone public clones without requiring an internal `export/package.json` directory.
- Polished the 1-minute install guide with a safe `--dry-run` preview example in `README.md`.

## 0.9.0

- VladZ merges its own finished job, with a new helper tool, into the branch the job started from, and only while you are on that branch: at `notice` and `auto` without a question, at `confirm` only with your yes, and never when nobody can answer. It makes only a fast-forward or a clean merge, worked out before anything is touched, with rename detection off, and every file the merge changes must be one the job's plan named. Your branch only moves forward; the merge never stashes your work or overwrites an ignored file of yours. A conflict, an uncommitted or untracked file of yours where the job writes, a job branch changed after the job finished, or a file in the job's commit that its plan did not name stops it with nothing changed. The reply gives the undo line. A refusal ends with one fixed line asking whoever reads it not to merge the job themselves and not to change the level.
- A job never commits an env file (other than one named `.example`, `.sample` or `.template`), a database file (`*.db`, `*.sqlite` and their journal files), or a file in a folder the job's own code writes local data to, as far as the helper can tell from that code. Starting a job refuses the first two by name; finishing stops all three with nothing committed and says the way through; if a git hook adds one to the job's commit, the commit is taken back off the job's branch (unless git cannot move that branch, which the reply then says); the merge refuses all three. There is no option that skips this.
- When a job changes a web app's pages, finishing it runs the readiness check first and lists its places to check. The check itself has new lines, each on its own and none changing the score: Open Graph tags, a canonical address, a robots file, a sitemap or security headers not found in the files it read; a page that asks search engines not to index it; and an ignore entry not found for env files, database files or a folder the code writes local data to. Whether the ignore rules cover those paths is asked of git itself; where git cannot answer, the line says it could not check. The finish reply also counts the test files in the job.
- VladZ's file asks for more in a first version: a logo mark drawn as SVG, the landing page served on `/`, pricing cards, payment only in the provider's test mode and labelled "test mode" (or a page saying it is not wired), a password strength bar, page metadata, robots.txt and sitemap.xml, 44-pixel tap targets, 16-pixel text, 4.5:1 contrast and no sideways scroll at 375 pixels. It also asks for tests with sign-in, encryption and parsing code, a parser that never cuts a value silently, and ignore entries for local data. It asks the assistant that calls VladZ to leave its job branches to it, and to run the tests and build after VladZ merges.
- A `--project` install adds a routing block to the project's `CLAUDE.md` between two marker lines, and the project's copy of the agent file asks Claude Code to use VladZ proactively for plain requests about the product. `--no-routing` leaves both out; `--uninstall` takes the block out and leaves your own text as it was. An install for your user writes neither. With routing on and the level at `notice`, a plain request ends with VladZ writing, and merging, without a question. Measured once (Claude Code 2.1.347, `claude -p`): a plain request for a first version was handed to VladZ in 1 of 1 runs, after the session had looked at the project with four calls of its own.

## 0.8.0

- In a run where nobody can answer, a job VladZ asks about is refused at once, as before, but the refusal now tells you how to set the permission level and tells the assistants reading it not to ask again, not to make the changes another way and not to change the level themselves. It ends with one fixed line for whoever reads it, which VladZ's file asks it to copy as the last line of its reply. The helper does not ask about the same plan again while it runs; a changed plan or a new session gets a new question.
- `--permission <level>` sets the permission level at install. The level is yours, for every project. A level that asks more counts at once and stays while the helper runs; one that asks less counts when the helper next starts.
- When asked to build a whole product, VladZ's file asks it to plan a first version from the words of the request (for a paid web app: a landing page, pricing with an honest upgrade path, server storage or a plain line on why not, security headers, a few tests, a create screen, a recovery code, sample data) and to build it as one job naming every file.

## 0.7.0

- The launch-readiness check also looks for launch faults the guides on vladz.ai describe, and names the guide that says how to fix each: secret-looking env names with a browser prefix, and the Supabase service-role key named in browser code (either one keeps the security area at 40 or below); env names the code reads that no example file it read lists; hardcoded local or Vercel addresses; account deletion where it saw no step that removes the sign-in, stops the billing or removes stored files; and, in Supabase SQL files, tables without row level security, rules with an always-true condition, insert rules without WITH CHECK, and links to the sign-in users without ON DELETE. Apart from the browser secrets, these are places to check, not proven faults, and they change no score.
- Ask VladZ for Supabase row security files and it writes, as a job, a read-only SQL inventory and a two-user test script that uses only the public key; the helper refuses either file if it names the service-role key.

## 0.6.0

- VladZ introduces itself as your virtual co-founder and vibe-code buddy.
- Called with `@vladz` inside a session, VladZ asks your session's assistant to start its answer with the line "Replying as VladZ:" and then show VladZ's reply word for word.

## 0.5.1

First public release.

- An agent file and a small helper: VladZ reads your repo and talks your product through with you, inside your own Claude Code.
- A launch-readiness check: one score, how much of it could be checked, what it found and where, and what it could not check.
- Small changes run as jobs on their own branch, with your approval first and an undo afterwards; jobs can also run in the background.
- A one-line install, an update, and an uninstall, for your user or for one project.
