'use client';
import React, { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { io, Socket } from 'socket.io-client';
import Mark from 'mark.js';
import {
  AlertTriangle, ArrowLeft, Check, ChevronDown, ChevronUp, Copy, ExternalLink, Home, Info,
  Loader2, Menu, RotateCcw, Search, Send, Shuffle, Trophy, X,
} from 'lucide-react';
import { LoadingScreen, type LoadingStatus } from '@/app/components/LoadingScreen';
import { ThemeToggle } from '@/app/components/ThemeToggle';
import {
  AiSolverStatus, CompareStat, ConfettiBurst, CountdownTimer, PathFlow, SectionCard, Stat,
} from '@/app/components/GameWidgets';
import { useNow } from '@/app/hooks/useNow';
import { SERVER_URL, displayTitle, sameTitle } from '@/app/lib/config';
import type {
  ArticleSummary, ChatMessage, HintMode, HintResult, NavError, Player, RoomData, RoomSettingsPatch,
} from '@/app/lib/types';

// Navigation waits for the server, which may itself wait out a Wikipedia rate limit (up to ~15 s).
const NAV_TIMEOUT_MS = 45000;
const HINT_COOLDOWN_MS = 2000;
const HINT_PENDING_MAX_MS = 30000;
const ARTICLE_ATTEMPTS = 4;
const ROUND_PRESETS_MIN = [1, 2, 3, 5, 10, 15, 20, 30];

const sleepUnlessAborted = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  const t = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
});

export default function GamePage() {
  return (
    <Suspense fallback={<LoadingScreen />}>
      <GameRoom />
    </Suspense>
  );
}

function GameRoom() {
  const params = useParams<{ roomId: string }>();
  const roomId = String(params.roomId ?? '');
  const searchParams = useSearchParams();
  const username = (searchParams.get('user') ?? '').trim();
  const router = useRouter();

  const [socket, setSocket] = useState<Socket | null>(null);
  const [myId, setMyId] = useState<string | null>(null);
  const [conn, setConn] = useState<LoadingStatus>('connecting');
  const [reconnecting, setReconnecting] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [room, setRoom] = useState<RoomData | null>(null);
  const [chat, setChat] = useState<ChatMessage[]>([]);
  const [chatInput, setChatInput] = useState('');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [goalOpen, setGoalOpen] = useState(false);
  const [goalSummary, setGoalSummary] = useState<ArticleSummary | null>(null);

  const [html, setHtml] = useState('');
  const [articleLoading, setArticleLoading] = useState(false);
  const [articleError, setArticleError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [navPending, setNavPending] = useState<string | null>(null);
  const [navError, setNavError] = useState<NavError | null>(null);
  const [hints, setHints] = useState<string[]>([]);
  const [hintNotice, setHintNotice] = useState<HintResult | null>(null);
  const [hintPending, setHintPending] = useState(false);
  const [hintCooldownUntil, setHintCooldownUntil] = useState(0);
  const [loadNote, setLoadNote] = useState<string | null>(null);
  const [settingsNotice, setSettingsNotice] = useState<string | null>(null);
  const currentArticleRef = useRef<string | undefined>(undefined);

  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [matchTotal, setMatchTotal] = useState(0);
  const [matchIndex, setMatchIndex] = useState(-1);

  const [confetti, setConfetti] = useState(0);
  const [copied, setCopied] = useState(false);
  const [topBarHeight, setTopBarHeight] = useState(0);

  const topBarRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const articleRef = useRef<HTMLDivElement>(null);
  const chatRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const navTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const celebratedRound = useRef<number | null>(null);

  // ----- Socket connection -----
  // The socket is stored in state so dependent UI re-renders when it changes.
  useEffect(() => {
    if (!username || !roomId) return;

    const s = io(SERVER_URL, { transports: ['websocket', 'polling'] });
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSocket(s);

    s.on('connect', () => {
      setMyId(s.id ?? null);
      setConn('connected');
      setReconnecting(false);
      setJoinError(null);
      s.emit('joinRoom', { roomId, username });
    });
    s.on('disconnect', () => setReconnecting(true));
    s.on('connect_error', () => setConn('error'));
    s.on('joined', ({ id }: { id: string }) => setMyId(id));
    s.on('roomUpdate', (data: RoomData) => setRoom(data));
    s.on('chatMessage', (msg: ChatMessage) => setChat((prev) => [...prev.slice(-199), msg]));
    s.on('hintResult', (r: HintResult) => {
      // A hint for an article the player has already left is stale: ignore it.
      if (r.article && !sameTitle(r.article, currentArticleRef.current)) return;
      setHintPending(false);
      setHintNotice(r);
      setHints(r.ok ? r.hints : []);
    });
    s.on('settingsError', ({ message }: { message: string }) => setSettingsNotice(message));
    s.on('articleNavigationError', (e: NavError) => {
      setNavPending(null);
      setArticleLoading(false);
      setNavError(e);
    });
    s.on('joinError', ({ message }: { message: string }) => {
      setJoinError(message);
      s.disconnect();
    });
    s.on('roomLeftConfirmation', () => {
      s.disconnect();
      router.push('/');
    });

    return () => {
      s.removeAllListeners();
      s.disconnect();
    };
  }, [roomId, username, router]);

  // ----- Derived state -----
  const me: Player | undefined = room && myId ? room.players[myId] : undefined;
  const roomStatus = room?.status;
  const roundKey = room?.startTime ?? null;
  const iAmPlaying = !!me && roomStatus === 'playing' && !me.finished;
  const iAmHost = !!room && !!myId && room.hostId === myId;
  const isWinner = !!me && me.finished && !me.lost;
  const isEliminated = !!me && me.finished && !!me.lost;
  const myArticle = me?.currentArticle;
  const myFinished = !!me?.finished;
  const hasRoom = !!room;

  // ----- Confetti once per round for the winner -----
  useEffect(() => {
    if (isWinner && roomStatus !== 'waiting' && roundKey !== null && celebratedRound.current !== roundKey) {
      celebratedRound.current = roundKey;
      setConfetti(Date.now());
    }
  }, [isWinner, roomStatus, roundKey]);

  // ----- Measure the top bar so the mobile side panel sits below it -----
  useEffect(() => {
    const el = topBarRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setTopBarHeight(el.offsetHeight));
    ro.observe(el);
    setTopBarHeight(el.offsetHeight);
    return () => ro.disconnect();
  }, [hasRoom]);

  // ----- Goal summary for the info dialog -----
  const goalArticle = room?.goalArticle;
  useEffect(() => {
    if (!goalArticle) return;
    let alive = true;
    fetch(`${SERVER_URL}/api/wiki-summary?title=${encodeURIComponent(goalArticle)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (alive && d) setGoalSummary(d); })
      .catch(() => { /* the summary is optional */ });
    return () => { alive = false; };
  }, [goalArticle]);

  // Keeps the latest article visible to socket handlers (to drop stale hints).
  useEffect(() => {
    currentArticleRef.current = myArticle;
  }, [myArticle]);

  // ----- Load the article the player is on (only when it actually changes) -----
  useEffect(() => {
    if (!myArticle || roomStatus !== 'playing' || myFinished) return;

    const ctrl = new AbortController();
    // Resetting UI state before the fetch starts is intentional.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setArticleLoading(true);
    setArticleError(null);
    setLoadNote(null);
    setHints([]);
    setHintNotice(null);
    setHintPending(false);
    setNavPending(null);
    if (navTimer.current) { clearTimeout(navTimer.current); navTimer.current = null; }

    const load = async () => {
      // Busy or unreachable Wikipedia is retried quietly; only a final failure is shown.
      for (let attempt = 1; ; attempt++) {
        let retryable = false;
        let message = '';
        let waitMs = 1500 * attempt;
        try {
          const res = await fetch(`${SERVER_URL}/api/article?title=${encodeURIComponent(myArticle)}`, { signal: ctrl.signal });
          const data = await res.json().catch(() => ({}));
          if (ctrl.signal.aborted) return;
          if (res.ok) {
            setLoadNote(null);
            setHtml(data.html);
            setArticleLoading(false);
            mainRef.current?.scrollTo({ top: 0 });
            return;
          }
          retryable = res.status === 503 || res.status === 502;
          message = data.error || `server responded ${res.status}`;
          // Wait as long as the server asks (capped), otherwise back off a little more each time.
          const hinted = Number(res.headers.get('Retry-After'));
          if (Number.isFinite(hinted) && hinted > 0) waitMs = Math.min(hinted, 20) * 1000;
        } catch (err) {
          if (ctrl.signal.aborted) return;
          retryable = true;
          message = (err as Error).message;
        }

        if (retryable && attempt < ARTICLE_ATTEMPTS) {
          setLoadNote(`Wikipedia is busy. Retrying (${attempt + 1}/${ARTICLE_ATTEMPTS})…`);
          await sleepUnlessAborted(waitMs, ctrl.signal);
          if (ctrl.signal.aborted) return;
          continue;
        }
        setLoadNote(null);
        setArticleLoading(false);
        setArticleError(`Couldn't load "${displayTitle(myArticle)}" (${message}).`);
        return;
      }
    };
    load();

    return () => {
      ctrl.abort();
      setArticleLoading(false);
    };
  }, [myArticle, myFinished, roomStatus, reloadToken]);

  // A hint request that never gets an answer should not leave the button stuck.
  useEffect(() => {
    if (!hintPending) return;
    const t = setTimeout(() => setHintPending(false), HINT_PENDING_MAX_MS);
    return () => clearTimeout(t);
  }, [hintPending]);

  // Settings messages fade on their own.
  useEffect(() => {
    if (!settingsNotice) return;
    const t = setTimeout(() => setSettingsNotice(null), 5000);
    return () => clearTimeout(t);
  }, [settingsNotice]);

  // ----- In-article search (Mark.js) -----
  useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(query), 250);
    return () => clearTimeout(t);
  }, [query]);

  useEffect(() => {
    const root = articleRef.current;
    if (!root) return;
    const marker = new Mark(root);
    marker.unmark({
      done: () => {
        const q = debouncedQuery.trim();
        if (!q) {
          setMatchTotal(0);
          setMatchIndex(-1);
          return;
        }
        marker.mark(q, {
          className: 'search-highlight',
          acrossElements: true,
          separateWordSearch: false,
          done: (total: number) => {
            setMatchTotal(total);
            setMatchIndex(total > 0 ? 0 : -1);
          },
        });
      },
    });
    return () => { marker.unmark(); };
  }, [debouncedQuery, html]);

  useEffect(() => {
    const root = articleRef.current;
    if (!root) return;
    const els = root.querySelectorAll<HTMLElement>('.search-highlight');
    els.forEach((e) => e.classList.remove('current-search-highlight'));
    if (matchIndex < 0 || els.length === 0) return;
    const el = els[Math.min(matchIndex, els.length - 1)];
    el.classList.add('current-search-highlight');
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [matchIndex, matchTotal, debouncedQuery, html]);

  const stepMatch = useCallback((dir: 1 | -1) => {
    if (matchTotal === 0) return;
    setMatchIndex((i) => (i + dir + matchTotal) % matchTotal);
  }, [matchTotal]);

  // ----- Keyboard shortcuts -----
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && iAmPlaying) {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      }
      if (e.key === 'Escape' && document.activeElement === searchRef.current) {
        setQuery('');
        searchRef.current?.blur();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [iAmPlaying]);

  // ----- Highlight the hinted link in the article -----
  useEffect(() => {
    if (hints.length === 0 || !articleRef.current) return;
    const links = Array.from(articleRef.current.querySelectorAll<HTMLAnchorElement>('a[data-title]'));
    const target = hints.map((h) => links.find((a) => a.dataset.title === h)).find(Boolean);
    if (!target) return;
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    target.classList.add('hint-highlight');
    const t = setTimeout(() => target.classList.remove('hint-highlight'), 5000);
    return () => clearTimeout(t);
  }, [hints, html]);

  // ----- Chat autoscroll -----
  useEffect(() => {
    if (chatRef.current) chatRef.current.scrollTop = chatRef.current.scrollHeight;
  }, [chat]);

  // ----- Actions -----
  const navigateTo = useCallback((title: string) => {
    if (!socket || !iAmPlaying || navPending || !room?.roundEndsAt) return;
    if (Date.now() >= room.roundEndsAt) return;
    if (me && sameTitle(me.currentArticle, title)) return;
    setNavError(null);
    setNavPending(title);
    if (navTimer.current) clearTimeout(navTimer.current);
    navTimer.current = setTimeout(() => {
      navTimer.current = null;
      setNavPending(null);
      setNavError({ message: 'The server is taking too long to respond.', failedTargetTitle: title, retryable: true });
    }, NAV_TIMEOUT_MS);
    socket.emit('navigate', { roomId, targetTitle: title });
  }, [socket, iAmPlaying, navPending, me, roomId, room]);

  const onArticleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const a = (e.target as HTMLElement).closest('a');
    if (!a) return;
    const title = a.getAttribute('data-title');
    if (!title) {
      if (a.getAttribute('href') === '#') e.preventDefault();
      return; // external links open in a new tab
    }
    e.preventDefault();
    navigateTo(title);
  };

  const retryNav = () => {
    if (!navError) return;
    const target = navError.failedTargetTitle;
    setNavError(null);
    navigateTo(target);
  };

  const goBack = () => {
    setArticleError(null);
    setNavError(null);
    if (socket && me && me.history.length > 1) socket.emit('goBack', { roomId });
  };

  const askHint = () => {
    if (!socket || !iAmPlaying || hintPending) return;
    const now = Date.now();
    if (now < hintCooldownUntil) return;
    setHintCooldownUntil(now + HINT_COOLDOWN_MS);
    setHintNotice(null);
    setHintPending(true);
    socket.emit('requestHint', { roomId });
  };

  const dismissHint = () => {
    setHints([]);
    setHintNotice(null);
  };

  const sendChat = () => {
    const text = chatInput.trim();
    if (!socket || !text) return;
    socket.emit('chatMessage', { roomId, message: text });
    setChatInput('');
  };

  const exitNow = () => {
    if (socket?.connected) socket.emit('leaveRoom', { roomId });
    router.push('/');
  };

  const leaveWithConfirm = () => {
    if (!confirm('Leave this room? Your progress will be lost.')) return;
    exitNow();
  };

  const startRace = () => socket?.emit('startGame', { roomId });

  const playAgain = () => {
    if (!socket || !room) return;
    if (room.status !== 'finished' && !confirm('Some players are still racing. Reset the game for everyone?')) return;
    socket.emit('playAgain', { roomId });
  };

  const retryAi = () => socket?.emit('solverRetry', { roomId });

  const updateSettings = (settings: RoomSettingsPatch) => socket?.emit('setRoomSettings', { roomId, settings });

  // `undefined` leaves a side unchanged, `null` picks a fresh random article for it.
  const setArticles = (start: string | null | undefined, goal: string | null | undefined) =>
    socket?.emit('setArticles', { roomId, start, goal });

  const copyInvite = async () => {
    const url = `${window.location.origin}/?room=${roomId}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      window.prompt('Copy this invite link:', url);
    }
  };

  // ----- Early states -----
  if (!username) {
    return (
      <CenteredMessage
        title="Pick a racer name first"
        body="Enter a name on the home page to join this room."
        action={{ label: 'Go to home', href: '/' }}
      />
    );
  }

  if (joinError) {
    return (
      <CenteredMessage
        title="Couldn't join this room"
        body={joinError}
        action={{ label: 'Back to home', href: '/' }}
      />
    );
  }

  if (!room) {
    return (
      <LoadingScreen
        status={conn}
        onRetry={() => window.location.reload()}
        message={conn === 'error' ? 'Check that the game server is running and NEXT_PUBLIC_BACKEND_URL points to it.' : undefined}
      />
    );
  }

  if (!me) {
    return <LoadingScreen status="connected" message="Joining the room…" />;
  }

  // ----- Main layout -----
  const playersSorted = Object.values(room.players).sort((a, b) =>
    (a.finished === b.finished ? 0 : a.finished ? -1 : 1) || (a.clicks || 0) - (b.clicks || 0)
  );

  return (
    <div className="app-shell flex flex-col bg-white dark:bg-slate-900 font-sans">
      <ConfettiBurst trigger={confetti} />

      {goalOpen && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm" role="dialog" aria-modal="true" aria-labelledby="goal-title">
          <div className="bg-white dark:bg-slate-800 rounded-2xl shadow-2xl max-w-lg w-full overflow-hidden border border-slate-200 dark:border-slate-700">
            <div className="p-6">
              <div className="flex justify-between items-start gap-4 mb-4">
                <h3 id="goal-title" className="text-2xl font-bold text-slate-800 dark:text-slate-100">{displayTitle(room.goalArticle)}</h3>
                <button type="button" onClick={() => setGoalOpen(false)} className="btn btn-icon btn-ghost !h-8 !w-8 rounded-full" aria-label="Close">
                  <X size={24} className="text-slate-500" />
                </button>
              </div>
              <div className="max-h-60 overflow-y-auto mb-6">
                <p className="text-slate-600 dark:text-slate-300 leading-relaxed">{goalSummary?.extract || 'Loading summary…'}</p>
              </div>
              <div className="flex gap-3">
                <button type="button" onClick={() => setGoalOpen(false)} className="btn btn-primary btn-lg flex-1">Got it!</button>
                {goalSummary?.content_urls?.desktop?.page && (
                  <a href={goalSummary.content_urls.desktop.page} target="_blank" rel="noopener noreferrer" className="btn btn-lg btn-muted px-4" aria-label="Open on Wikipedia">
                    <ExternalLink size={20} />
                  </a>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      <div ref={topBarRef} className="shrink-0 relative z-50">
        <header className="bg-gradient-to-r from-blue-700 to-indigo-700 dark:from-slate-800 dark:to-slate-900 text-white px-3 py-2.5 sm:px-4 sm:py-3 shadow-lg">
          <div className="flex items-center gap-x-3 gap-y-2.5 flex-wrap md:flex-nowrap">
            <div className="min-w-0 w-full md:w-auto md:flex-none md:max-w-[34%]">
              <p className="text-[10px] text-blue-200 uppercase font-black tracking-widest leading-none mb-1">Target goal</p>
              <div className="flex items-center gap-1.5 min-w-0">
                <h1 className="text-base sm:text-lg md:text-xl font-black text-yellow-300 leading-tight truncate">{displayTitle(room.goalArticle)}</h1>
                <button type="button" onClick={() => setGoalOpen(true)} className="btn btn-icon btn-glass shrink-0 !h-7 !w-7 text-yellow-300" aria-label="Goal info" title="Goal info">
                  <Info size={14} />
                </button>
              </div>
            </div>

            <div className="flex items-center justify-center gap-2 sm:gap-3 flex-1 md:flex-none">
              {roomStatus === 'playing' && room.roundEndsAt && <CountdownTimer endsAt={room.roundEndsAt} />}
              <div className="bg-blue-800/40 dark:bg-slate-700/50 px-4 py-1.5 sm:px-5 sm:py-2 rounded-2xl border border-white/10 flex flex-col items-center">
                <p className="text-[10px] text-blue-200 uppercase font-black tracking-widest">Clicks</p>
                <p className="text-xl sm:text-3xl font-black leading-none tabular-nums" aria-live="polite">{me.clicks}</p>
              </div>
              {iAmPlaying && (
                <HintButton
                  cooldownUntil={hintCooldownUntil}
                  pending={hintPending}
                  cost={room.hintCost}
                  left={room.maxHints > 0 ? Math.max(0, room.maxHints - (me.hintCount || 0)) : null}
                  onClick={askHint}
                />
              )}
            </div>

            <div className="flex items-center gap-2 ml-auto md:ml-0">
              <button
                type="button"
                onClick={copyInvite}
                className="hidden sm:inline-flex btn btn-glass"
                title="Copy invite link"
              >
                {copied ? <Check size={14} /> : <Copy size={14} />}
                Room {roomId}
              </button>
              <ThemeToggle />
              <button type="button" onClick={leaveWithConfirm} className="btn btn-glass btn-glass-danger uppercase">
                Exit
              </button>
              <button
                type="button"
                className="md:hidden btn btn-icon btn-primary shadow-lg"
                onClick={() => setDrawerOpen((o) => !o)}
                aria-label={drawerOpen ? 'Close players panel' : 'Open players panel'}
                aria-expanded={drawerOpen}
                aria-controls="side-panel"
              >
                {drawerOpen ? <X size={20} /> : <Menu size={20} />}
              </button>
            </div>
          </div>
        </header>

        {iAmPlaying && (
          <div className="bg-slate-50 dark:bg-slate-800 border-b border-slate-200 dark:border-slate-700 px-3 py-2 overflow-x-auto whitespace-nowrap">
            <div className="flex items-center gap-2 text-[11px] sm:text-xs">
              <span className="font-bold text-slate-500 dark:text-slate-400 uppercase shrink-0">Your path:</span>
              {me.history.map((step, i) => (
                <React.Fragment key={`${i}-${step}`}>
                  <span className="px-2 py-0.5 bg-white dark:bg-slate-700 rounded border border-slate-200 dark:border-slate-600 font-medium text-slate-700 dark:text-slate-200 shrink-0">
                    {displayTitle(step)}
                  </span>
                  {i < me.history.length - 1 && <span className="text-slate-400 shrink-0" aria-hidden="true">→</span>}
                </React.Fragment>
              ))}
            </div>
          </div>
        )}
      </div>

      {reconnecting && (
        <div className="bg-amber-100 dark:bg-amber-900/60 text-amber-800 dark:text-amber-200 text-xs font-semibold text-center py-1.5 px-3 shrink-0" role="status">
          Connection lost. Reconnecting…
        </div>
      )}

      <div className="flex flex-1 min-h-0 relative">
        {drawerOpen && (
          <div className="md:hidden fixed inset-0 bg-black/50 z-30" style={{ top: topBarHeight }} onClick={() => setDrawerOpen(false)} aria-hidden="true" />
        )}

        <aside
          id="side-panel"
          className={`w-72 max-w-[85vw] bg-slate-100 dark:bg-slate-800 border-r border-slate-200 dark:border-slate-700 p-4 overflow-y-auto overscroll-contain
            fixed right-0 bottom-0 z-40 transition-transform duration-300 ease-in-out
            md:static md:z-auto md:translate-x-0 md:shrink-0 md:h-auto
            ${drawerOpen ? 'translate-x-0' : 'translate-x-full md:translate-x-0'}`}
          style={{ top: topBarHeight }}
        >
          <h2 className="font-bold text-lg mb-3 pb-2 border-b border-slate-300 dark:border-slate-600 text-slate-700 dark:text-slate-200">
            Players ({playersSorted.length})
          </h2>
          <ul className="space-y-3">
            {playersSorted.map((p) => (
              <PlayerCard key={p.id} p={p} isMe={p.id === myId} isHost={p.id === room.hostId} />
            ))}
          </ul>

          <div className="mt-6">
            <h2 className="font-bold text-lg mb-3 pb-2 border-b border-slate-300 dark:border-slate-600 text-slate-700 dark:text-slate-200">Room chat</h2>
            <div ref={chatRef} className="bg-slate-50 dark:bg-slate-700 h-48 md:h-56 overflow-y-auto p-3 rounded-lg border border-slate-200 dark:border-slate-600 mb-3 flex flex-col gap-2 text-sm" aria-live="polite">
              {chat.length === 0 && <p className="text-slate-400 text-xs">No messages yet. Say hi!</p>}
              {chat.map((msg, i) => (
                <div key={i} className="flex items-start gap-1">
                  <span className="font-semibold text-blue-600 dark:text-blue-300 shrink-0">{msg.username}:</span>
                  <span className="text-slate-800 dark:text-slate-100 break-words min-w-0">{msg.message}</span>
                </div>
              ))}
            </div>
            <form className="flex" onSubmit={(e) => { e.preventDefault(); sendChat(); }}>
              <input
                type="text"
                placeholder="Type a message…"
                aria-label="Chat message"
                maxLength={500}
                className="flex-1 min-w-0 h-10 px-3 border border-slate-300 rounded-l-lg focus:ring-2 focus:ring-blue-500 outline-none dark:bg-slate-600 dark:border-slate-500 dark:text-white text-sm"
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
              />
              <button type="submit" disabled={!chatInput.trim()} className="btn btn-icon btn-primary rounded-l-none rounded-r-lg h-10" aria-label="Send">
                <Send size={16} />
              </button>
            </form>
          </div>
        </aside>

        <main ref={mainRef} className="flex-1 min-w-0 overflow-y-auto overscroll-contain bg-white dark:bg-slate-900 relative">
          {articleLoading && <div className="progress-bar sticky top-0 z-30" aria-hidden="true" />}

          {roomStatus === 'waiting' && (
            <WaitingView
              room={room}
              iAmHost={iAmHost}
              onStart={startRace}
              onRetryAi={retryAi}
              copied={copied}
              onCopy={copyInvite}
              roomId={roomId}
              onUpdateSettings={updateSettings}
              onSetArticles={setArticles}
              settingsNotice={settingsNotice}
            />
          )}

          {roomStatus !== 'waiting' && (roomStatus === 'finished' || myFinished) && (
            <FinishedView
              room={room}
              me={me}
              isWinner={isWinner}
              isEliminated={isEliminated}
              roomId={roomId}
              myId={myId}
              iAmHost={iAmHost}
              onPlayAgain={playAgain}
              onRetryAi={retryAi}
              onExit={exitNow}
            />
          )}

          {roomStatus === 'playing' && !myFinished && (
            <div className="pb-8">
              <div className="sticky top-0 z-20 bg-white/95 dark:bg-slate-900/95 backdrop-blur border-b border-slate-200 dark:border-slate-700 shadow-sm">
                <div className="max-w-4xl mx-auto px-3 sm:px-4 py-2.5 flex items-center gap-2">
                  <div className="relative flex-1 min-w-0">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" size={18} aria-hidden="true" />
                    <input
                      ref={searchRef}
                      type="text"
                      placeholder="Search this article (Ctrl+F)"
                      className="w-full h-10 pl-10 pr-24 bg-slate-50 dark:bg-slate-800 border-2 border-slate-200 dark:border-slate-700 rounded-xl focus:border-blue-500 focus:ring-4 focus:ring-blue-100 dark:focus:ring-blue-900/30 outline-none text-sm sm:text-base dark:text-white"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') { e.preventDefault(); stepMatch(e.shiftKey ? -1 : 1); }
                      }}
                      aria-label="Search article content"
                    />
                    {query && (
                      <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1.5 bg-white dark:bg-slate-700 px-2 py-0.5 rounded-lg border border-slate-200 dark:border-slate-600">
                        <span className="text-xs font-mono font-bold text-slate-600 dark:text-slate-300" aria-live="polite">
                          {matchTotal > 0 ? `${matchIndex + 1}/${matchTotal}` : '0 matches'}
                        </span>
                        <button type="button" onClick={() => setQuery('')} className="text-slate-400 hover:text-slate-600 p-1" aria-label="Clear search">
                          <X size={14} />
                        </button>
                      </div>
                    )}
                  </div>
                  <button type="button" onClick={() => stepMatch(-1)} disabled={matchTotal === 0} className="btn btn-icon btn-muted" aria-label="Previous match">
                    <ChevronUp size={18} />
                  </button>
                  <button type="button" onClick={() => stepMatch(1)} disabled={matchTotal === 0} className="btn btn-icon btn-primary" aria-label="Next match">
                    <ChevronDown size={18} />
                  </button>
                </div>
              </div>

              {navError && (
                <Banner tone="red" onDismiss={() => setNavError(null)}>
                  <span className="flex-1 min-w-0">{navError.message}</span>
                  {navError.retryable && (
                    <button type="button" onClick={retryNav} className="font-bold underline shrink-0">Try again</button>
                  )}
                </Banner>
              )}

              {hintPending && (
                <p className="mx-3 sm:mx-4 md:mx-6 mt-3 text-xs text-amber-700 dark:text-amber-300 flex items-center gap-2" role="status">
                  <Loader2 size={14} className="animate-spin" /> Finding a hint…
                </p>
              )}

              {hintNotice && hintNotice.ok && (
                <Banner tone="amber" onDismiss={dismissHint}>
                  <span className="font-bold uppercase text-xs">{hintNotice.hints.length > 0 ? 'Hint:' : 'Tip:'}</span>
                  {hintNotice.hints.map((h) => (
                    <span key={h} className="bg-white dark:bg-slate-800 px-2 py-0.5 rounded border border-amber-200 dark:border-amber-800 text-xs font-semibold">{displayTitle(h)}</span>
                  ))}
                  {hintNotice.advice && <span className="text-xs">{hintNotice.advice}</span>}
                  {hintNotice.note && <span className="basis-full text-xs opacity-80">{hintNotice.note}</span>}
                </Banner>
              )}

              {hintNotice && !hintNotice.ok && (
                <Banner tone="red" onDismiss={dismissHint}>
                  <span className="flex-1 min-w-0">{hintNotice.message ?? 'No hint right now.'}</span>
                </Banner>
              )}

              {navPending && (
                <p className="mx-3 sm:mx-4 md:mx-6 mt-3 text-xs text-slate-500 dark:text-slate-400 flex items-center gap-2" role="status">
                  <Loader2 size={14} className="animate-spin" /> Opening “{displayTitle(navPending)}”…
                </p>
              )}

              {loadNote && !articleError && (
                <p className="mx-3 sm:mx-4 md:mx-6 mt-3 text-xs text-slate-500 dark:text-slate-400 flex items-center gap-2" role="status">
                  <Loader2 size={14} className="animate-spin" /> {loadNote}
                </p>
              )}

              {articleError && (
                <div className="mx-3 sm:mx-4 mt-4 p-4 rounded-xl border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-950/40 text-center max-w-lg md:mx-auto">
                  <p className="font-bold text-red-600 dark:text-red-400 flex items-center justify-center gap-2"><AlertTriangle size={18} /> Couldn&apos;t load the article</p>
                  <p className="text-sm text-red-700 dark:text-red-300 mt-1">{articleError}</p>
                  <div className="flex flex-wrap justify-center gap-3 mt-4">
                    <button type="button" onClick={() => setReloadToken((n) => n + 1)} className="btn btn-danger"><RotateCcw size={16} /> Retry</button>
                    <button type="button" onClick={goBack} className="btn btn-primary"><ArrowLeft size={16} /> Go back</button>
                  </div>
                </div>
              )}

              <div className="px-3 sm:px-4 md:px-6 lg:px-8">
                <div className={`article-content-wrapper max-w-4xl mx-auto transition-opacity duration-200 ${articleLoading ? 'opacity-60' : 'opacity-100'}`}>
                  <div ref={articleRef} className="wiki-article-container" onClick={onArticleClick} dangerouslySetInnerHTML={{ __html: html }} />
                </div>
              </div>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}

// ---------- Sub-components ----------

function CenteredMessage({ title, body, action }: { title: string; body: string; action: { label: string; href: string } }) {
  return (
    <div className="flex flex-col items-center justify-center min-h-[100dvh] p-6 text-center bg-slate-50 dark:bg-slate-900">
      <h1 className="text-2xl font-bold text-slate-800 dark:text-slate-100 mb-2">{title}</h1>
      <p className="text-slate-500 dark:text-slate-400 mb-6 max-w-md">{body}</p>
      <Link href={action.href} className="btn btn-lg btn-primary px-6">{action.label}</Link>
    </div>
  );
}

function HintButton({ cooldownUntil, pending, cost, left, onClick }: {
  cooldownUntil: number;
  pending: boolean;
  cost: number;
  left: number | null;
  onClick: () => void;
}) {
  // Ticks while mounted, so the button re-enables on time without re-rendering the page.
  const now = useNow(250);
  const exhausted = left === 0;
  const ready = now >= cooldownUntil && !pending && !exhausted;
  const costLabel = cost > 0 ? `−${cost}` : 'free';
  const title = exhausted
    ? 'No hints left for this race'
    : `${cost > 0 ? `Costs ${cost} points` : 'No point cost'}${left !== null ? ` · ${left} left` : ''}`;
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={!ready}
      className="btn btn-amber uppercase"
      title={title}
    >
      {pending ? 'Finding…' : exhausted ? 'No hints' : `Hint (${costLabel})`}
    </button>
  );
}

function PlayerCard({ p, isMe, isHost }: { p: Player; isMe: boolean; isHost: boolean }) {
  return (
    <li
      className={`p-3 rounded-lg shadow-sm border
        ${isMe ? 'bg-blue-50 border-blue-200 dark:bg-blue-950 dark:border-blue-800' : 'bg-white dark:bg-slate-700 border-slate-100 dark:border-slate-600'}
        ${p.finished && !p.lost ? 'ring-2 ring-green-400 dark:ring-green-600' : ''}`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex-1 min-w-0">
          <div className="flex items-center flex-wrap gap-1">
            <span className={`font-semibold text-sm truncate ${isMe ? 'text-blue-700 dark:text-blue-300' : 'text-slate-800 dark:text-slate-100'}`}>{p.username}</span>
            {isMe && <span className="text-[10px] bg-blue-100 dark:bg-blue-800 text-blue-700 dark:text-blue-200 px-1.5 py-0.5 rounded">You</span>}
            {isHost && <span className="text-[10px] bg-yellow-100 dark:bg-yellow-800 text-yellow-700 dark:text-yellow-200 px-1.5 py-0.5 rounded">Host</span>}
            {p.disconnected && <span className="text-[10px] text-amber-500">· reconnecting…</span>}
          </div>
          <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate mt-0.5">{displayTitle(p.currentArticle)}</div>
        </div>
        <div className="flex flex-col items-end shrink-0">
          <span className="text-xs font-mono bg-slate-200 dark:bg-slate-600 text-slate-600 dark:text-slate-200 px-2 py-0.5 rounded-full whitespace-nowrap">{p.clicks} click{p.clicks === 1 ? "" : "s"}</span>
          <span className={`text-[10px] font-bold mt-0.5 ${p.points < 0 ? 'text-red-500' : 'text-green-600 dark:text-green-400'}`}>Score: {p.points}</span>
        </div>
      </div>
      <div className="flex items-center justify-between mt-1 text-[10px] text-slate-400">
        <span>Hints: {p.hintCount || 0}</span>
        {p.finished && (p.lost
          ? <span className="font-black text-red-500">ELIMINATED</span>
          : <span className="flex items-center gap-1 font-black text-green-600 dark:text-green-400"><Trophy size={12} /> FINISHED ({Math.floor(p.time || 0)}s)</span>
        )}
      </div>
    </li>
  );
}

function Banner({ tone, children, onDismiss }: { tone: 'red' | 'amber'; children: React.ReactNode; onDismiss: () => void }) {
  const styles = tone === 'red'
    ? 'bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-800 text-red-700 dark:text-red-300'
    : 'bg-amber-50 dark:bg-amber-900/30 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200';
  return (
    <div className={`mx-3 sm:mx-4 md:mx-6 mt-3 p-3 rounded-lg border flex items-center gap-2 flex-wrap text-sm ${styles}`} role={tone === 'red' ? 'alert' : 'status'}>
      {children}
      <button type="button" onClick={onDismiss} className="ml-auto text-xs font-bold opacity-70 hover:opacity-100 shrink-0">Dismiss</button>
    </div>
  );
}

const HINT_OPTIONS: { value: HintMode; label: string; help: string }[] = [
  { value: 'heuristic', label: 'Nudge', help: 'Points toward a related link' },
  { value: 'smart', label: 'Best next click', help: 'Reveals the next link on the shortest path' },
];

function formatRoundLength(totalSeconds: number): string {
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  if (m === 0) return `${s} sec`;
  if (s === 0) return `${m} min`;
  return `${m} min ${s} sec`;
}

function WaitingView({
  room, iAmHost, onStart, onRetryAi, copied, onCopy, roomId, onUpdateSettings, onSetArticles, settingsNotice,
}: {
  room: RoomData;
  iAmHost: boolean;
  onStart: () => void;
  onRetryAi: () => void;
  copied: boolean;
  onCopy: () => void;
  roomId: string;
  onUpdateSettings: (patch: RoomSettingsPatch) => void;
  onSetArticles: (start: string | null | undefined, goal: string | null | undefined) => void;
  settingsNotice: string | null;
}) {
  const playerCount = Object.keys(room.players).length;
  return (
    <div className="flex flex-col items-center justify-center min-h-full p-6 text-center max-w-2xl mx-auto gap-5">
      <div className="text-5xl" aria-hidden="true">🏁</div>
      <h2 className="text-2xl sm:text-3xl font-black text-slate-800 dark:text-slate-100">
        {iAmHost ? 'You are the host' : 'Waiting for the host to start'}
      </h2>
      <p className="text-slate-500 dark:text-slate-400">{playerCount} racer{playerCount === 1 ? '' : 's'} in the room</p>

      <div className="grid sm:grid-cols-2 gap-3 w-full">
        <div className="rounded-xl border border-slate-200 dark:border-slate-700 p-4 bg-slate-50 dark:bg-slate-800">
          <p className="text-[10px] uppercase font-black text-slate-400 tracking-widest">Start</p>
          <p className="font-bold text-slate-700 dark:text-slate-200 break-words">{displayTitle(room.startArticle)}</p>
        </div>
        <div className="rounded-xl border border-slate-200 dark:border-slate-700 p-4 bg-slate-50 dark:bg-slate-800">
          <p className="text-[10px] uppercase font-black text-slate-400 tracking-widest">Goal</p>
          <p className="font-bold text-slate-700 dark:text-slate-200 break-words">{displayTitle(room.goalArticle)}</p>
        </div>
      </div>

      {iAmHost && (
        <button type="button" onClick={onStart} className="btn btn-lg btn-success px-8 uppercase">
          Start race
        </button>
      )}

      <button type="button" onClick={onCopy} className="btn btn-primary">
        {copied ? <Check size={16} /> : <Copy size={16} />} {copied ? 'Invite link copied' : `Copy invite (room ${roomId})`}
      </button>

      {iAmHost ? (
        <HostSettings room={room} onUpdateSettings={onUpdateSettings} onSetArticles={onSetArticles} settingsNotice={settingsNotice} />
      ) : (
        <SettingsSummary room={room} />
      )}

      <div className="rounded-xl border border-indigo-200 dark:border-indigo-800 bg-indigo-50/60 dark:bg-indigo-950/30 px-5 py-3">
        <p className="text-[10px] uppercase font-black tracking-widest text-indigo-500 mb-1">AI benchmark</p>
        <AiSolverStatus room={room} onRetry={onRetryAi} />
      </div>
    </div>
  );
}

function SettingRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-2">
      <p className="text-[10px] uppercase font-black tracking-widest text-slate-400">{label}</p>
      {children}
    </div>
  );
}

function HostSettings({ room, onUpdateSettings, onSetArticles, settingsNotice }: {
  room: RoomData;
  onUpdateSettings: (patch: RoomSettingsPatch) => void;
  onSetArticles: (start: string | null | undefined, goal: string | null | undefined) => void;
  settingsNotice: string | null;
}) {
  const hintMode: HintMode = room.hintMode ?? 'heuristic';
  const [customMinutes, setCustomMinutes] = useState('');
  const fieldClass = 'h-9 px-3 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 dark:text-white text-sm focus:ring-2 focus:ring-amber-400 outline-none';

  const submitCustomMinutes = (e: React.FormEvent) => {
    e.preventDefault();
    const m = Number(customMinutes);
    if (!Number.isInteger(m) || m < 1 || m > 60) return;
    onUpdateSettings({ roundSeconds: m * 60 });
    setCustomMinutes('');
  };

  return (
    <div className="w-full rounded-2xl border border-amber-200 dark:border-amber-800 bg-amber-50/60 dark:bg-amber-950/30 px-5 py-5 text-left space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[10px] uppercase font-black tracking-widest text-amber-600">Race settings</p>
        <p className="text-[11px] text-slate-500 dark:text-slate-400">Only you can change these, and only before the race starts</p>
      </div>

      <SettingRow label="Race length">
        <div className="flex flex-wrap gap-2">
          {ROUND_PRESETS_MIN.map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={room.roundSeconds === m * 60}
              className={`btn btn-sm ${room.roundSeconds === m * 60 ? 'btn-amber' : 'btn-ghost'}`}
              onClick={() => onUpdateSettings({ roundSeconds: m * 60 })}
            >
              {m} min
            </button>
          ))}
        </div>
        <form className="flex flex-wrap items-center gap-2" onSubmit={submitCustomMinutes}>
          <input
            type="number"
            min={1}
            max={60}
            inputMode="numeric"
            placeholder="Custom minutes (1–60)"
            aria-label="Custom race length in minutes"
            value={customMinutes}
            onChange={(e) => setCustomMinutes(e.target.value)}
            className={`${fieldClass} w-48`}
          />
          <button type="submit" className="btn btn-sm btn-muted" disabled={!customMinutes}>Set</button>
          <span className="text-xs text-slate-500 dark:text-slate-400">Current: <span className="font-bold">{formatRoundLength(room.roundSeconds)}</span></span>
        </form>
      </SettingRow>

      <SettingRow label="Hint style">
        <div role="radiogroup" aria-label="Hint style" className="inline-flex rounded-xl bg-white dark:bg-slate-800 p-1 border border-amber-200 dark:border-amber-800 gap-1">
          {HINT_OPTIONS.map((o) => (
            <button
              key={o.value}
              type="button"
              role="radio"
              aria-checked={hintMode === o.value}
              onClick={() => onUpdateSettings({ hintMode: o.value })}
              className={`btn btn-sm ${hintMode === o.value ? 'btn-amber' : 'btn-ghost'}`}
            >
              {o.label}
            </button>
          ))}
        </div>
        <p className="text-xs text-slate-500 dark:text-slate-400">{HINT_OPTIONS.find((o) => o.value === hintMode)?.help}.</p>
      </SettingRow>

      <div className="grid sm:grid-cols-3 gap-4">
        <NumberSetting
          key={`hintCost-${room.hintCost}`}
          label="Hint cost"
          suffix="points"
          min={0}
          max={200}
          value={room.hintCost}
          onCommit={(n) => onUpdateSettings({ hintCost: n })}
        />
        <NumberSetting
          key={`maxHints-${room.maxHints}`}
          label="Hints per racer"
          suffix="0 = unlimited"
          min={0}
          max={20}
          value={room.maxHints}
          onCommit={(n) => onUpdateSettings({ maxHints: n })}
        />
        <NumberSetting
          key={`clickCost-${room.clickCost}`}
          label="Cost per click"
          suffix="points"
          min={0}
          max={100}
          value={room.clickCost}
          onCommit={(n) => onUpdateSettings({ clickCost: n })}
        />
      </div>

      <SettingRow label="Articles">
        <div className="grid sm:grid-cols-2 gap-3">
          <ArticleInput label="Start" current={room.startArticle} pinned={!!room.startPinned} onApply={(t) => onSetArticles(t, undefined)} />
          <ArticleInput label="Goal" current={room.goalArticle} pinned={!!room.goalPinned} onApply={(t) => onSetArticles(undefined, t)} />
        </div>
        <button type="button" className="btn btn-sm btn-ghost" onClick={() => onSetArticles(null, null)}>
          <Shuffle size={14} /> Shuffle both
        </button>
      </SettingRow>

      {settingsNotice && (
        <p role="alert" className="text-sm font-semibold text-red-600 dark:text-red-400">{settingsNotice}</p>
      )}
    </div>
  );
}

function NumberSetting({ label, suffix, min, max, value, onCommit }: {
  label: string;
  suffix: string;
  min: number;
  max: number;
  value: number;
  onCommit: (n: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  const commit = () => {
    const n = Number(draft);
    if (draft.trim() !== '' && Number.isInteger(n) && n >= min && n <= max) {
      if (n !== value) onCommit(n);
    } else {
      setDraft(String(value));
    }
  };
  return (
    <label className="block space-y-1">
      <span className="text-[10px] uppercase font-black tracking-widest text-slate-400">{label}</span>
      <span className="flex items-center gap-2">
        <input
          type="number"
          inputMode="numeric"
          min={min}
          max={max}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commit(); } }}
          className="h-9 w-24 px-3 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 dark:text-white text-sm focus:ring-2 focus:ring-amber-400 outline-none"
        />
        <span className="text-xs text-slate-500 dark:text-slate-400">{suffix}</span>
      </span>
    </label>
  );
}

function ArticleInput({ label, current, pinned, onApply }: {
  label: string;
  current: string;
  pinned: boolean;
  onApply: (title: string | null) => void;
}) {
  const [draft, setDraft] = useState('');
  return (
    <form
      className="space-y-1"
      onSubmit={(e) => { e.preventDefault(); onApply(draft.trim() || null); }}
    >
      <label className="text-[10px] uppercase font-black tracking-widest text-slate-400 block">
        {label} {pinned && <span className="text-amber-600">· chosen</span>}
      </label>
      <div className="flex gap-2">
        <input
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={displayTitle(current)}
          aria-label={`${label} article`}
          maxLength={300}
          className="flex-1 min-w-0 h-9 px-3 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 dark:text-white text-sm focus:ring-2 focus:ring-amber-400 outline-none"
        />
        <button type="submit" className="btn btn-sm btn-primary">{draft.trim() ? 'Set' : 'Random'}</button>
      </div>
    </form>
  );
}

function SettingsSummary({ room }: { room: RoomData }) {
  const hintLabel = HINT_OPTIONS.find((o) => o.value === (room.hintMode ?? 'heuristic'))?.label ?? 'Nudge';
  const items: [string, string][] = [
    ['Race length', formatRoundLength(room.roundSeconds)],
    ['Hints', `${hintLabel} · ${room.hintCost > 0 ? `${room.hintCost} points each` : 'free'}`],
    ['Hints per racer', room.maxHints > 0 ? `${room.maxHints}` : 'Unlimited'],
    ['Cost per click', `${room.clickCost} points`],
  ];
  return (
    <div className="w-full rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50/60 dark:bg-amber-950/30 px-5 py-4 text-left">
      <p className="text-[10px] uppercase font-black tracking-widest text-amber-600 mb-3">Race settings</p>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-sm">
        {items.map(([k, v]) => (
          <div key={k}>
            <dt className="text-xs text-slate-500 dark:text-slate-400">{k}</dt>
            <dd className="font-bold text-slate-700 dark:text-slate-200">{v}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function FinishedView({
  room, me, isWinner, isEliminated, roomId, myId, iAmHost, onPlayAgain, onRetryAi, onExit,
}: {
  room: RoomData;
  me: Player;
  isWinner: boolean;
  isEliminated: boolean;
  roomId: string;
  myId: string | null;
  iAmHost: boolean;
  onPlayAgain: () => void;
  onRetryAi: () => void;
  onExit: () => void;
}) {
  const sol = room.aiSolution;
  const myClicks = me.clicks ?? 0;
  const aiClicks = sol?.found ? sol.clicks : null;

  const heroTone = isWinner
    ? 'from-emerald-50 via-green-50 to-teal-50 dark:from-emerald-950 dark:via-green-950 dark:to-teal-950 border-emerald-300 dark:border-emerald-700'
    : isEliminated
      ? 'from-red-50 to-orange-50 dark:from-red-950 dark:to-orange-950 border-red-300 dark:border-red-700'
      : 'from-blue-50 to-indigo-50 dark:from-blue-950 dark:to-indigo-950 border-blue-300 dark:border-blue-700';

  return (
    <div className="w-full max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8 space-y-6">
      <div className={`rounded-3xl p-6 sm:p-8 text-center shadow-2xl border-2 bg-gradient-to-br ${heroTone}`}>
        {isWinner ? (
          <>
            <div className="text-6xl mb-3" aria-hidden="true">🏆</div>
            <h2 className="text-3xl sm:text-4xl font-black text-emerald-700 dark:text-emerald-300 mb-2">Victory!</h2>
            <p className="text-lg font-bold text-emerald-700 dark:text-emerald-300">You reached the goal!</p>
            <div className="flex flex-wrap justify-center gap-3 mt-6">
              <Stat label="Clicks" value={myClicks} accent="emerald" />
              <Stat label="Time" value={`${Math.floor(me.time ?? 0)}s`} accent="emerald" />
              <Stat label="Score" value={me.points} accent="emerald" />
            </div>
            {room.status === 'playing' && (
              <p className="mt-6 inline-flex items-center gap-2 text-sm font-bold text-slate-600 dark:text-slate-300">
                <Loader2 className="animate-spin" size={16} /> Waiting for the others to finish…
              </p>
            )}
          </>
        ) : isEliminated ? (
          <>
            <div className="text-6xl mb-3" aria-hidden="true">⏱️</div>
            <h2 className="text-3xl sm:text-4xl font-black text-red-600 dark:text-red-400 mb-2">Eliminated</h2>
            <p className="text-base font-bold text-red-600/80 dark:text-red-300/80">A faster player beat your click count. Still a great run!</p>
            <div className="flex flex-wrap justify-center gap-3 mt-6">
              <Stat label="Clicks" value={myClicks} accent="red" />
              <Stat label="Score" value={me.points} accent="red" />
            </div>
          </>
        ) : (
          <>
            <div className="text-6xl mb-3" aria-hidden="true">🏁</div>
            <h2 className="text-3xl sm:text-4xl font-black text-blue-700 dark:text-blue-300 mb-2">Race over</h2>
            <p className="text-base font-semibold text-slate-600 dark:text-slate-400">
              {room.endReason === 'timeout' ? '⏰ Time expired!' : 'Round complete'} · Room {roomId}
            </p>
          </>
        )}
      </div>

      {me.history.length > 0 && (
        <SectionCard title="Your path" badge={`${Math.max(0, me.history.length - 1)} clicks`} accent="blue">
          <PathFlow path={me.history} />
        </SectionCard>
      )}

      <SectionCard title="🤖 AI optimal path" accent="indigo" badge={!room.aiSolving && aiClicks !== null ? `${aiClicks} clicks` : undefined}>
        {sol?.found && sol.path.length > 0 ? (
          <>
            <PathFlow path={sol.path} variant="ai" />
            <div className="mt-5 grid grid-cols-2 gap-3">
              <CompareStat label="You" value={myClicks} color="blue" />
              <CompareStat label="AI" value={sol.clicks} color="indigo" />
            </div>
            <p className="mt-4 text-center text-sm font-bold text-slate-600 dark:text-slate-400">
              {myClicks <= sol.clicks
                ? '🎉 You matched or beat the AI!'
                : `You were ${myClicks - sol.clicks} click${myClicks - sol.clicks === 1 ? '' : 's'} over the optimal path.`}
            </p>
          </>
        ) : (
          <div className="py-2"><AiSolverStatus room={room} onRetry={onRetryAi} /></div>
        )}
      </SectionCard>

      {room.finalRanking && room.finalRanking.length > 0 && (
        <SectionCard title="🏆 Final standings" accent="amber" badge={room.endReason === 'timeout' ? 'Time expired' : undefined}>
          <ol className="space-y-2">
            {room.finalRanking.map((r, i) => (
              <li
                key={r.id}
                className={`flex items-center justify-between gap-3 rounded-xl p-3 border
                  ${i === 0 && r.finished && !r.lost
                    ? 'bg-amber-50 dark:bg-amber-950/40 border-amber-300 dark:border-amber-700'
                    : 'bg-white dark:bg-slate-800 border-slate-200 dark:border-slate-700'}
                  ${r.id === myId ? 'ring-2 ring-blue-400/60' : ''}`}
              >
                <div className="flex items-center gap-3 min-w-0">
                  <span className={`text-lg font-black w-6 shrink-0 ${i === 0 && r.finished && !r.lost ? 'text-amber-500' : 'text-slate-400'}`}>{i + 1}</span>
                  <span className="font-bold text-slate-700 dark:text-slate-200 truncate">{r.username}</span>
                  {r.id === myId && <span className="text-[10px] bg-blue-100 dark:bg-blue-900 text-blue-700 dark:text-blue-300 px-1.5 py-0.5 rounded shrink-0">You</span>}
                  {r.finished && !r.lost && <span className="text-[10px] font-black text-green-600 shrink-0">✓ DONE</span>}
                  {r.lost && <span className="text-[10px] font-black text-red-500 shrink-0">OUT</span>}
                </div>
                <div className="text-right text-xs font-mono text-slate-500 dark:text-slate-400 shrink-0">
                  <div>{r.clicks} clicks</div>
                  {r.closeness >= 0 && !r.finished && <div className="text-[10px]">{r.closeness} hop{r.closeness === 1 ? '' : 's'} from goal</div>}
                </div>
              </li>
            ))}
          </ol>
        </SectionCard>
      )}

      <div className="flex flex-col sm:flex-row gap-3 justify-center pt-2">
        {iAmHost && (
          <button type="button" onClick={onPlayAgain} className="btn btn-lg btn-success px-8">
            Play again
          </button>
        )}
        <button type="button" onClick={onExit} className="btn btn-lg btn-dark px-8">
          <Home size={18} /> Exit to home
        </button>
      </div>
    </div>
  );
}
