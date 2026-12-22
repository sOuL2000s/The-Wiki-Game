'use client';
import React, { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Dices, Loader2, Sparkles, Trophy, Users } from 'lucide-react';
import { ThemeToggle } from '@/app/components/ThemeToggle';
import { SERVER_URL, ROOM_ID_PATTERN, USERNAME_PATTERN } from '@/app/lib/config';

const NAME_SUGGESTIONS = [
  'WikiRacer', 'SpeedReader', 'LinkHunter', 'ArticleExplorer', 'KnowledgeSeeker',
  'PageNavigator', 'InfoGatherer', 'FactFinder', 'LinkJumper', 'RaceMaster',
];

type ServerState = 'checking' | 'online' | 'offline';

export default function Home() {
  const router = useRouter();
  const [username, setUsername] = useState('');
  const [room, setRoom] = useState('');
  const [userError, setUserError] = useState<string | null>(null);
  const [roomError, setRoomError] = useState<string | null>(null);
  const [isJoining, setIsJoining] = useState(false);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [server, setServer] = useState<ServerState>('checking');

  // Client-only values (random order, URL params, live status): they must be set after mount
  // to avoid server/client markup mismatches.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSuggestions([...NAME_SUGGESTIONS].sort(() => Math.random() - 0.5).slice(0, 3));

    const invited = new URLSearchParams(window.location.search).get('room');
    if (invited && ROOM_ID_PATTERN.test(invited)) setRoom(invited);

    const ctrl = new AbortController();
    const timeout = setTimeout(() => ctrl.abort(), 5000);
    fetch(`${SERVER_URL}/health`, { signal: ctrl.signal })
      .then((r) => setServer(r.ok ? 'online' : 'offline'))
      .catch(() => setServer('offline'))
      .finally(() => clearTimeout(timeout));
    return () => { clearTimeout(timeout); ctrl.abort(); };
  }, []);

  const validateUser = (u: string) => {
    if (u.length === 0) { setUserError(null); return false; }
    if (u.length < 3) { setUserError('Use at least 3 characters.'); return false; }
    if (!USERNAME_PATTERN.test(u)) { setUserError('Letters and numbers only (max 15).'); return false; }
    setUserError(null);
    return true;
  };

  const validateRoom = (r: string) => {
    if (r.length === 0) { setRoomError(null); return false; }
    if (r.length < 3) { setRoomError('Room code needs at least 3 digits.'); return false; }
    if (!ROOM_ID_PATTERN.test(r)) { setRoomError('Room codes are numbers only.'); return false; }
    setRoomError(null);
    return true;
  };

  const canSubmit = USERNAME_PATTERN.test(username) && ROOM_ID_PATTERN.test(room) && !isJoining;

  const handleJoin = (e?: React.FormEvent) => {
    e?.preventDefault();
    const okUser = validateUser(username);
    const okRoom = validateRoom(room);
    if (!okUser || !okRoom) return;
    setIsJoining(true);
    router.push(`/game/${room}?user=${encodeURIComponent(username)}`);
  };

  const randomRoom = () => {
    setRoom(String(1000 + Math.floor(Math.random() * 9000)));
    setRoomError(null);
  };

  return (
    <main className="relative min-h-[100dvh] flex flex-col items-center justify-center px-4 py-10 overflow-hidden">
      <div className="particles-container" aria-hidden="true">
        {Array.from({ length: 24 }, (_, i) => (
          <div
            key={i}
            className="particle"
            style={{
              left: `${(i * 37) % 100}%`,
              animationDelay: `${(i * 0.83) % 18}s`,
              animationDuration: `${16 + ((i * 7) % 14)}s`,
            }}
          />
        ))}
      </div>

      <div className="absolute top-4 right-4 z-20 flex items-center gap-2">
        <ServerBadge state={server} />
        <ThemeToggle />
      </div>

      <div className="relative z-10 w-full max-w-md animate-in fade-in slide-in-from-bottom-4 duration-700">
        <div className="glass rounded-3xl p-6 sm:p-8 shadow-2xl">
          <div className="flex flex-col items-center mb-8">
            <div className="relative">
              <div className="pulse-ring rounded-full">
                {/* eslint-disable-next-line @next/next/no-img-element -- static SVG logo */}
                <img src="/logo.svg" alt="" className="w-20 h-20 sm:w-24 sm:h-24 mb-4 drop-shadow-2xl" />
              </div>
              <Sparkles className="absolute -top-2 -right-2 text-yellow-400 animate-pulse" size={24} aria-hidden="true" />
            </div>
            <h1 className="text-4xl sm:text-5xl font-black text-center bg-gradient-to-r from-blue-400 to-purple-400 bg-clip-text text-transparent tracking-tight">
              WikiRace
            </h1>
            <p className="text-center text-white/70 mt-2 text-sm font-medium">
              Race through Wikipedia in the fewest clicks!
            </p>
          </div>

          <form onSubmit={handleJoin} className="space-y-5" noValidate>
            <div className="space-y-1">
              <label htmlFor="username" className="text-sm font-medium text-white/80 block mb-1">Choose your racer name</label>
              <input
                id="username"
                type="text"
                autoComplete="off"
                placeholder="e.g. WikiRacer"
                className={`w-full p-3.5 rounded-xl bg-white/5 text-white placeholder-white/30 border transition-all outline-none
                  ${userError ? 'border-red-400 ring-2 ring-red-400/30' : 'border-white/15 focus:ring-2 focus:ring-blue-400/50'}`}
                value={username}
                onChange={(e) => {
                  const val = e.target.value.replace(/[^a-zA-Z0-9]/g, '').slice(0, 15);
                  setUsername(val);
                  validateUser(val);
                }}
                maxLength={15}
                aria-invalid={!!userError}
                aria-describedby="username-error"
              />
              {!username && suggestions.length > 0 && (
                <div className="flex gap-2 mt-2 flex-wrap items-center">
                  <span className="text-xs text-white/50">Try:</span>
                  {suggestions.map((s) => (
                    <button key={s} type="button" onClick={() => { setUsername(s); setUserError(null); }} className="text-xs px-2 py-1 rounded-full bg-white/5 border border-white/10 hover:bg-white/10 text-white/70 hover:text-white transition-colors">
                      {s}
                    </button>
                  ))}
                </div>
              )}
              <p id="username-error" className="text-red-300 text-xs font-semibold px-1 min-h-[1rem]">{userError}</p>
            </div>

            <div className="space-y-1">
              <label htmlFor="room" className="text-sm font-medium text-white/80 block mb-1">Room code</label>
              <div className="flex gap-2">
                <input
                  id="room"
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  placeholder="3–10 digits"
                  className={`flex-1 min-w-0 p-3.5 rounded-xl bg-white/5 text-white placeholder-white/30 border transition-all outline-none
                    ${roomError ? 'border-red-400 ring-2 ring-red-400/30' : 'border-white/15 focus:ring-2 focus:ring-blue-400/50'}`}
                  value={room}
                  onChange={(e) => {
                    const val = e.target.value.replace(/[^0-9]/g, '').slice(0, 10);
                    setRoom(val);
                    validateRoom(val);
                  }}
                  maxLength={10}
                  aria-invalid={!!roomError}
                  aria-describedby="room-error"
                />
                <button type="button" onClick={randomRoom} className="px-4 rounded-xl bg-white/10 border border-white/15 text-white hover:bg-white/20 transition-colors inline-flex items-center gap-2" title="Generate a random room code">
                  <Dices size={18} aria-hidden="true" />
                  <span className="hidden sm:inline text-sm font-semibold">Random</span>
                  <span className="sr-only sm:hidden">Random room code</span>
                </button>
              </div>
              <p id="room-error" className="text-red-300 text-xs font-semibold px-1 min-h-[1rem]">{roomError}</p>
              <p className="text-xs text-white/50 px-1">Share the code with friends. A new code creates the room automatically.</p>
            </div>

            <button
              type="submit"
              disabled={!canSubmit}
              className="w-full py-3.5 rounded-xl font-bold text-white transition-all duration-300 disabled:opacity-50 disabled:cursor-not-allowed bg-gradient-to-r from-blue-500 to-purple-500 hover:shadow-lg hover:shadow-blue-500/30"
            >
              <span className="flex items-center justify-center gap-2">
                {isJoining ? (
                  <><Loader2 className="animate-spin" size={18} /> Joining race…</>
                ) : (
                  <><Users size={18} /> Enter race <Trophy className="text-yellow-300" size={16} /></>
                )}
              </span>
            </button>
          </form>

          <div className="mt-6 text-center">
            <p className="text-xs text-white/50">🏁 Race against others to reach the goal article first!</p>
          </div>
        </div>
      </div>
    </main>
  );
}

function ServerBadge({ state }: { state: ServerState }) {
  const map = {
    checking: { dot: 'bg-slate-400', label: 'Checking server…' },
    online: { dot: 'bg-emerald-400', label: 'Server online' },
    offline: { dot: 'bg-red-400', label: 'Server offline' },
  } as const;
  const m = map[state];
  return (
    <span role="status" className="hidden sm:inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-white/10 border border-white/15 text-xs font-semibold text-white/80">
      <span className={`w-2 h-2 rounded-full ${m.dot}`} aria-hidden="true" />
      {m.label}
    </span>
  );
}
