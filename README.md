# 🌐 The Wiki Game (WikiRace)

A multiplayer web game where players race from a starting Wikipedia article to a target article, using only the links inside articles.

### 🎮 [Play the Live Demo](https://the-wiki-game.netlify.app/)

---

## 🚀 Features

- **Real-time multiplayer rooms** over Socket.IO, with invite links and random room codes.
- **Validated navigation**: the server checks that every click is a real link on the page you're viewing.
- **AI benchmark**: a bidirectional solver finds the optimal click path for every round, usually in a few seconds. Every hop is verified against the rendered page.
- **Host settings**: the host sets everything in the lobby before the race: race length (1–60 minutes or a preset), hint style, hint cost, hints per racer, points per click, and the start and goal articles (or shuffle them). Guests see the same settings read-only. Env vars (`ROUND_DURATION_MS`, `HINT_MODE`, `HINT_COST`, `CLICK_COST`, `MAX_HINTS`) set the defaults.
- **Hints**: the host picks the style: **Nudge** (a related link) or **Best next click** (the shortest path's next link). A hint is charged only when it is delivered, so a failed or stale hint costs nothing.
- **Reliable Wikipedia access**: rate limits (HTTP 429) and outages are absorbed by the server, which waits out `Retry-After`, retries with backoff, coalesces identical requests and falls back to the last good copy. Players see a "busy, retrying" note, not an error code.
- **Live leaderboard** with clicks, score, hints, and current article for every racer.
- **Reconnect support**: a dropped player can rejoin under the same name within the grace period.
- **Room chat**, in-article search (Ctrl+F), light and dark themes, and a responsive layout for phones.

---

## 🛠️ Tech Stack

**Frontend:** Next.js 16 (App Router), React 19, Tailwind CSS 4, Socket.IO client, Mark.js, Lucide icons.
**Backend:** Node.js 18+, Express, Socket.IO, Axios, Cheerio.

---

## 📦 Setup

### Backend (`wikigame/`)

```bash
cd wikigame
cp .env.example .env        # optional; all settings have defaults
npm install
npm start                   # http://localhost:3001
npm test                    # solver unit tests + end-to-end server tests (offline)
```

### Frontend (`wikigame/frontend/`)

```bash
cd wikigame/frontend
cp .env.example .env.local  # set NEXT_PUBLIC_BACKEND_URL to your backend
npm install
npm run dev                 # http://localhost:3000
npm run build && npm start  # production build
```

`NEXT_PUBLIC_BACKEND_URL` is required in production. `NEXT_PUBLIC_SOCKET_URL` is also accepted for backwards compatibility.

### Deployment checklist

1. Deploy the backend (Render, Railway, Fly.io, etc.). Set `CORS_ORIGIN` to your frontend URL.
2. Deploy the frontend (Netlify/Vercel). Set `NEXT_PUBLIC_BACKEND_URL` to the backend's public URL and rebuild.
3. Set `WIKI_CONTACT` on the backend to a real contact URL or email, as Wikipedia's API guidelines ask.
4. Open the frontend: the home page shows **Server online** when the backend is reachable.

---

## 📖 How to Play

1. Enter a racer name and a room code, or press **Random** for a new code.
2. Share the room (the **Copy invite** button creates a link that pre-fills the code).
3. The host presses **Start race**. Everyone starts at the same article.
4. Click blue links to move. Reach the goal first, or with the fewest clicks when time runs out.
5. Racers who take more clicks than the leader are eliminated.

---

## 🧭 Project structure

```
wikigame/
├── server.js            Socket.IO room logic, validation, persistence, HTTP API
├── wiki.js              Cached, rate-limited Wikipedia client and HTML cleaner
├── solver.js            Bidirectional shortest-path solver (edge-verified)
├── test/
│   ├── solver.test.js   Solver unit tests (in-memory graph)
│   ├── fake-wiki.js     In-memory Wikipedia used by the end-to-end test
│   └── e2e.test.js      Full server tests over Socket.IO
└── frontend/app/
    ├── page.tsx                 Home: name, room code, invite links, server status
    ├── game/[roomId]/page.tsx   Game room: article view, standings, AI status, chat
    ├── components/              LoadingScreen, GameWidgets, ThemeToggle
    └── lib/                     Config, shared types
```

---

## 🧪 Testing

- `npm test` (in `wikigame/`) runs 23 backend tests with no network access: solver unit tests, Wikipedia rate-limit tests, and end-to-end tests against a fake Wikipedia, so they're deterministic.
- The frontend was checked with TypeScript, ESLint, a production build, and browser end-to-end runs (desktop, mobile, and two players).

---

## 📄 License

MIT License.

**Built with ❤️ by [sOuL2000s](https://github.com/sOuL2000s)**. Wikipedia content is available under CC BY-SA; please keep attribution if you redistribute article text.
