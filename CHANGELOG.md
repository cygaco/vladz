# Changelog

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
