# Changelog and roadmap

## Fixed

**Hints ("Best next click" costing 50 points with no hint)**
- The 50-point penalty was taken before the hint was computed and never refunded. Points are now charged only when a hint is delivered for the page the player is still on.
- The best-next-click search had an 8 s budget and silently fell back to a different kind of hint on timeout. It now gets 20 s (`SMART_HINT_TIMEOUT_MS`), and a fallback says so in the banner.
- A late hint could appear for a page the player had already left. Hints are now tied to the article they were requested on.
- Failures show a clear "no points were charged" message, not a generic non-link tip.

**Rate limits (HTTP 429)**
- A 429 used to fail the hint, the article load or the click straight away, after about one second of retries.
- The Wikipedia client now honours `Retry-After`, pauses all requests during a limit, retries with jittered backoff within a 15 s budget (`WIKI_RETRY_BUDGET_MS`), shares identical in-flight requests, and serves the last good copy during an outage.
- Browsers never receive a 429. Busy Wikipedia returns 503 with `Retry-After`, and the article view retries quietly before showing an error.

**AI solver ("AI is computing the optimal path…" hanging)**
- The old solver searched one direction, fetching hundreds of articles per layer. It often hit a 90 s timeout and reported "not found".
- It is now bidirectional (start forward, goal backward via "what links here"). It expands the smaller frontier, uses cached requests with a concurrency limit, and has hard time and request budgets.
- Each hop is verified against the rendered page, so the AI path is always clickable.
- The UI shows elapsed time, a retry button after 45 s, and the reason when no path is found.

**Cheating / validation**
- Clicks are validated server-side: the target must be a link on the player's current page.
- Socket events are validated, and handler errors can no longer crash the process.
- Joining a room while a race is running is rejected with a clear message.

**Bugs**
- Two players joining a new room at the same moment could overwrite each other's room.
- Chat escaped `<` and `>` twice, so `<b>` displayed as literal text.
- Links to `File:`, `Category:`, and `#anchors` counted as in-game navigation.
- Article HTML lost its classes during cleaning, so tables and thumbnails were unstyled.
- The article refetched on every room update, resetting the reader's scroll position.
- Dark mode CSS (`.dark`) never applied; the app only used `prefers-color-scheme`.
- The hint lookup built a CSS selector from raw text, which broke on quotes.
- A title containing `/` broke the hint route.
- Persistence rewrote the whole room file every 10 s and wrote a backup each time.

**Responsive and UI**
- Mobile header no longer squeezes the goal title.
- A players/chat drawer works on phones.
- Height uses `dvh`, so mobile browser toolbars don't cut the layout.
- Loading state shows real connection status and a retry, not a fake progress bar.
- A thin progress bar shows article loading without blurring the page.

**Build**
- TypeScript errors are no longer silenced (`ignoreBuildErrors` removed). The app type-checks and lints cleanly.

## Added
- Host-controlled race settings in the lobby: race length (presets or 1–60 minutes), hint style, hint cost, hints per racer, points per click, and start/goal articles (chosen or shuffled). Guests see the same settings read-only.
- Backend tests for the Wikipedia retry behaviour (`test/wiki-retry.test.js`) and an end-to-end test for host settings.
- Random room codes, invite links (`/?room=1234`), and a copy-invite button.
- Light/dark theme toggle, following the system preference on first visit.
- Server status badge on the home page, and a `/health` endpoint.
- Reconnect banner.
- Per-room hint style chosen by the host in the lobby (Nudge or Best next click).
- Backend test suite: 8 solver unit tests and 5 end-to-end tests against an in-memory Wikipedia.

## Suggested next steps
1. **Accounts and stats**: persist users, games played, best clicks, and an Elo rating (see `plan.md`).
2. **Daily challenge**: a shared seed per date for the same start and goal worldwide, with a daily leaderboard.
3. **Difficulty control**: pick start and goal pairs by known shortest-path length (2–3, 4–5, 6+ clicks).
4. **Replays**: store each room's click history and replay it after the round.
5. **Real storage**: move room state to Redis (live) and Postgres (history) once you run several instances.
6. **Rate limiting** on `/api/article` and `/api/wiki-summary`, and a cache-control header.
7. **Hint tuning**: score hints by path distance and tune the penalty.
8. **Accessibility**: keyboard navigation of links, an ARIA live region for race events, and a reduced-motion setting for confetti.
9. **Observability**: structured logs and error reporting (for example Sentry) on both client and server.
10. **Content safety**: make sure goal articles are not disambiguation or list pages, and add an opt-out for sensitive topics.
