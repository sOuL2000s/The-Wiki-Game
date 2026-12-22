'use client';
import { useEffect, useState } from 'react';
import { Wifi, WifiOff } from 'lucide-react';

const tips = [
  '💡 Wikipedia has over 6 million articles in English!',
  '🎯 Click the blue links inside an article to move between pages.',
  '🏆 The goal is to reach the target article in the fewest clicks.',
  '⏱️ The clock starts when the host clicks "Start Race".',
  '🔍 Press Ctrl+F (or ⌘F) to search within the article.',
  '💡 Hints cost points, but they can save a lot of time.',
  '🏅 The player with the fewest clicks wins the race!',
];

export type LoadingStatus = 'connecting' | 'connected' | 'error';

export function LoadingScreen({
  status = 'connecting',
  message,
  onRetry,
}: {
  status?: LoadingStatus;
  message?: string;
  onRetry?: () => void;
}) {
  const [tip, setTip] = useState(0);
  const [slow, setSlow] = useState(false);

  useEffect(() => {
    const t = setInterval(() => setTip((p) => (p + 1) % tips.length), 4000);
    const s = setTimeout(() => setSlow(true), 8000);
    return () => { clearInterval(t); clearTimeout(s); };
  }, []);

  const connected = status === 'connected';
  const failed = status === 'error';

  return (
    <div className="flex flex-col items-center justify-center min-h-[100dvh] bg-gradient-to-br from-slate-50 via-white to-slate-50 dark:from-slate-900 dark:via-slate-800 dark:to-slate-900 font-sans px-6 text-center">
      <div className="relative mb-8" aria-hidden="true">
        <div className="w-28 h-28 rounded-full border-4 border-blue-500/20 animate-spin-slow">
          <div className="w-full h-full rounded-full border-4 border-blue-500/40 border-t-blue-500 animate-spin" style={{ animationDuration: '3s' }} />
        </div>
        <div className="absolute inset-0 flex items-center justify-center">
          <div className="w-14 h-14 bg-gradient-to-br from-blue-500 to-purple-600 rounded-2xl shadow-2xl animate-float flex items-center justify-center">
            <span className="text-white font-bold text-2xl">W</span>
          </div>
        </div>
      </div>

      <h2 className="text-3xl font-bold bg-gradient-to-r from-blue-600 to-purple-600 dark:from-blue-400 dark:to-purple-400 bg-clip-text text-transparent mb-2">
        {failed ? "Can't reach the server" : 'Getting your race ready'}
      </h2>

      <p className="text-slate-500 dark:text-slate-400 mb-5 max-w-md" role="status">
        {message || (connected ? 'Joining the room…' : 'Connecting to the game server…')}
      </p>

      {slow && !connected && (
        <p className="text-sm text-amber-600 dark:text-amber-400 mb-4 max-w-md">
          This is taking longer than expected. If the server was idle, it can take up to a minute to wake up.
        </p>
      )}

      {failed && onRetry && (
        <button type="button" onClick={onRetry} className="px-5 py-2.5 rounded-xl bg-blue-600 text-white font-bold hover:bg-blue-700 transition-colors mb-6">
          Try again
        </button>
      )}

      <div className="flex items-center gap-2 px-4 py-2 bg-white/60 dark:bg-slate-800/60 rounded-full border border-slate-200 dark:border-slate-700 mb-6">
        {connected ? (
          <><Wifi size={16} className="text-green-500" aria-hidden="true" /><span className="text-sm text-green-600 dark:text-green-400 font-medium">Connected</span></>
        ) : (
          <><WifiOff size={16} className="text-amber-500" aria-hidden="true" /><span className="text-sm text-amber-600 dark:text-amber-400 font-medium">{failed ? 'Offline' : 'Connecting…'}</span></>
        )}
      </div>

      <div className="max-w-md w-full bg-white/70 dark:bg-slate-800/70 rounded-xl p-4 border border-slate-200/50 dark:border-slate-700/50 shadow-lg min-h-[72px] flex items-center justify-center">
        <p key={tip} className="text-sm text-slate-600 dark:text-slate-300 animate-fade-in">{tips[tip]}</p>
      </div>
    </div>
  );
}
