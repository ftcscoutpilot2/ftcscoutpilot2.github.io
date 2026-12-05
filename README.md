# Cyber Mustangs Scouting — deploy + live sync

Static site. No build step. Works fully offline. Live sync is optional —
leave it off and the app behaves exactly as before (local storage + JSON export).

```
index.html             the app
sync.js                Supabase sync (outbox + receiver polling)
sw.js                  offline cache  ← bump CACHE when you change index.html
manifest.webmanifest   installable / add-to-home-screen
icon-192.png icon-512.png
supabase/schema.sql    run once in the Supabase SQL editor
.github/workflows/keepalive.yml   stops the free project from pausing
.github/workflows/pages.yml       optional: deploy on push
```

## 1. Deploy the site

**GitHub Pages:** push these files to the repo root → Settings → Pages →
Deploy from a branch → `main` / `(root)`. (Or keep `pages.yml` and choose
"GitHub Actions" as the source instead.)

**Vercel:** import the repo, framework preset **Other**, no build command.

Must be **https** — the service worker won't run otherwise.

## 2. Set up Supabase

> Already done for Team 24052: the project URL and publishable key are baked in
> as defaults in `sync.js` (top of the file). Each device only needs an **event
> code**, a **scout name**, a **mode**, and **Sync enabled**. To point the app at
> a different project, change `DEF_URL` / `DEF_KEY` or just type over them in the
> settings panel.


1. New project at supabase.com (free plan is fine).
2. SQL Editor → New query → paste `supabase/schema.sql` → Run.
3. Settings → API → copy the **Project URL** and the **publishable key**
   (`sb_publishable_...`; a legacy `anon` JWT still works).

   Publishable keys are sent on the `apikey` header only — they are not JWTs,
   so they must not go in `Authorization: Bearer`. The app handles both.

## 3. Configure each device

In the app: **Save / Load → Live sync**. Fill in the URL, anon key, an **event
code that is identical on every device**, and the scout's name. Tick
**Sync enabled**, then pick the mode:

**Scout device**
- Pushes everything that scout enters. Offline it queues and sends on reconnect.
- Pulls down a *read-only* list of teams other scouts are on: greyed out, struck
  through, not clickable, labelled "Being scouted by <name>". That's so two
  scouts don't cover the same team. They never appear in the pick list or matrix.
- A scout's own teams are never touched by what anyone else sends.

**Pit device**
- Pulls every scout's entries and merges them into one picture. Switching a
  device to Pit unlocks anything it was showing read-only and re-reads the whole
  event, so nothing stays as an empty placeholder.
- Everything is editable and deletable here. A team deleted in the pit stays
  deleted through later polls, and only returns if a scout sends newer data
  for it. Save / Load → Housekeeping clears everything that arrived over sync
  in one go, keeping teams entered on that device.
- Its own edits push back out, so a fix made in the pit reaches everyone.
- Resolves conflicts (below).

Press **Save sync settings**, then **Test connection**. The header chip reads
`Synced`, `N waiting`, `Offline`, or `● Pit • N to decide`.

## How merging works

- **Nothing is sent while you are typing.** A team is pushed 2.5s after its last
  edit, so typing `12345` never creates teams 1, 12, 123 and 1234. If you change
  a team's number afterwards, the old number is retracted and disappears from the
  pit.
- **One row per (event, team, device).** A scout only ever writes their own row,
  so scouts cannot overwrite each other.
- **Notes, autos and match rows are unioned.** Two scouts logging the same auto
  differently gives you two entries; delete the extra in the pit and it stays
  deleted — it won't come back on the next poll.
- **Capabilities are ticked-by-anyone.** An unticked box means "didn't see it",
  not "it can't", so these merge rather than conflict.
- **Ratings, team name, drivetrain, robot description and robot dimensions are
  conflict-checked.** If devices agree, the value is applied silently. If they
  disagree, nothing is overwritten and a **Conflicts** tab appears showing each
  disagreement with both values and who said what. Tap one to keep it; the
  choice is remembered and won't be asked again unless a third value appears.
- **Anything typed in the pit wins.** A value edited by hand is never overwritten
  by an incoming snapshot.

## 4. Keep the free project awake

Supabase pauses Free-plan projects after ~1 week of no database activity.
`keepalive.yml` pings it Mondays and Thursdays.

Repo → Settings → Secrets and variables → Actions → New repository secret:

- `SUPABASE_URL` — `https://xxxx.supabase.co` (no trailing slash)
- `SUPABASE_ANON_KEY` — the publishable key (`sb_publishable_...`) or legacy anon key

Then Actions → Supabase keep-alive → **Run workflow** once to confirm it
returns `HTTP 200`.

Two gotchas: GitHub disables scheduled workflows in a repo with no commits for
60 days (push something, or run it by hand), and scheduled runs can be delayed
during busy periods — the twice-a-week schedule leaves plenty of margin.

## Shipping a new version
1. Edit `index.html`.
2. Bump `CACHE` in `sw.js` (`cms-scout-v2` → `v3`).
3. Push.

Devices show a "newer version is ready" bar and keep running the old version
until someone taps Reload. **Don't deploy during an event.**
