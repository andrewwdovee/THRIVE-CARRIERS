# Recovered 2026-12-15

The cloud container this project was built in was replaced, and 35 commits
that had never been pushed went with it — GitHub write access was refused
for the whole of that session, so nothing reached the remote.

What came back, and from where:

| File | Recovered from |
|---|---|
| `app/style.css` | `#tc-style` in the published preview artifact |
| `app/logo.svg` | `window.TC_LOGO` in the same page |
| `app/logo-tile.svg` | the watermark data URI in the CSS |
| `data/carriers.json` | `#tc-carriers` |
| `data/state.json` | the preview's seed block, mapped back to app shape |
| `test/fake-supabase.js` | `#tc-fake` |
| `web/data.js` | `#tc-data` |
| `web/app.js` | `#tc-code` |

`build/build-preview.js` and `build/build-web.js` were rewritten by hand;
the preview they produce matches the published one byte for byte in size
and renders identically.

## Still missing

- `web/config.json` — the Supabase project URL and anon key. The project is
  `bnwpogwacogzojzbplwq.supabase.co`; the anon key is readable from the
  Supabase dashboard (Project Settings, API) or from the deployed page's
  `TC_CONFIG`. It is public by design: row-level security, not secrecy, is
  what protects the data.
- `db/schema.sql` and `db/bootstrap.sql` — already applied to the live
  Supabase project, so the database is intact; only the local copy is gone.
- `test/web.spec.js`, `test/onboard.spec.js`, `test/signup-errors.spec.js`,
  `test/password-eye.spec.js` — 41 checks. The stand-in they run against
  (`test/fake-supabase.js`) survived; the specs themselves did not.

## Don't let this happen again

Commit and push to a remote. If GitHub access stays read-only, take the
repo off the container another way after any session that matters.
