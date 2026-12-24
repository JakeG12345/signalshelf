# Launch fixes and redesign: implementation plan

**Goal:** Every saved item reachable, transcript spending capped, rating easy, guest shelves kept on the Home Screen, and an app that puts the shelf first.

**Spec:** Report changes 1, 2, 3, 4, 6 and 7, approved by Ryan on 24 Dec 2026. Not in scope: 5 and 8 to 12.

**Execution:** native, in one session, tests first for server and pure logic, browser script for the UI.

## Constraints
- Notes and transcripts never leave a user's own responses. Public data uses explicit public columns. Every query is user-scoped.
- Only text we fetched or generated goes in the shared transcript cache, never text a user sent.
- Saving always works, with or without a transcript. Interactions stay optimistic.
- Copy: short, plain, sentence case, no em dashes. Blue only for lit bars, the current place and found words.

## Review focus
- Sort order must be stable when many items share a timestamp (paging would skip or repeat items).
- Typing in notes before they load, or while offline, must not overwrite or lose text.
- Logging out must not be undone by the cookie.
- Unpunctuated captions must still split into paragraphs.
- Search words that only match in notes must not break the transcript view.

## Tasks
1. **Paging.** `shared/core.js`: add `e.id` to every order; snippet from the best matching column. `/api/entries?limit&offset`. App loads 100 more near the end of the list.
2. **Spending.** `worker/src/spend.js`: `take(db, bucket, units, limit, windowSec) -> bool` (atomic, takes nothing when refused), `giveBack`, `spend(db, userId, limits, kind, units) -> '' | 'user' | 'site'`, `refund`, `paidYouTubeTranscript`. Defaults: 60 videos and 10 podcast hours per person per 30 days; 100 videos and 20 podcast hours per day for the site. `LIMIT_*` overrides. YouTube text shared through `podcast_transcripts` under `yt_<id>`; "no captions" remembered for 7 days.
3. **Home Screen.** `GET /api/meta` sets `ss_key` (HttpOnly, SameSite=Lax, 400 days). `POST /api/auth/restore` returns the key. Log out and delete clear it.
4. **People in the app.** `GET /api/people?q=` returns `{ people, picks }` from public columns only.
5. **App redesign.** `server/public/index.html`, `server/public/reader.js` (`paragraphs(text)`, `matcher(query, text)`). Bottom bar, shelf, save sheet, rate-after-save bar, item page with autosave, People, profile, You.
6. **Verify.** Both suites, phone-size browser run, push to `main`, check the live site, update CLAUDE.md.
