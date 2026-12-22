'use client';
import React, { useEffect, useRef } from 'react';
import { Loader2 } from 'lucide-react';
import { useNow } from '@/app/hooks/useNow';
import type { AiSolution, RoomData } from '@/app/lib/types';
import { displayTitle } from '@/app/lib/config';

const SOLVER_PATIENCE_MS = 45000;

export function CountdownTimer({ endsAt }: { endsAt: number }) {
  const now = useNow(250);
  const remaining = Math.max(0, endsAt - now);
  const totalSec = Math.ceil(remaining / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  const urgent = remaining < 30000;
  return (
    <div
      className={`flex flex-col items-center px-4 py-2 rounded-2xl backdrop-blur-sm border ${urgent ? 'bg-red-600/40 border-red-300/40 animate-pulse' : 'bg-blue-800/40 dark:bg-slate-700/50 border-white/10'}`}
      role="timer"
      aria-live="off"
    >
      <p className="text-[10px] text-blue-200 uppercase font-black tracking-widest mb-0 md:mb-1">Time Left</p>
      <p className={`text-2xl md:text-3xl font-black leading-none ${urgent ? 'text-red-100' : 'text-white'} tabular-nums`}>
        {String(m).padStart(2, '0')}:{String(s).padStart(2, '0')}
      </p>
    </div>
  );
}

export function ConfettiBurst({ trigger }: { trigger: number }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    if (trigger <= 0) return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const resize = () => {
      canvas.width = window.innerWidth * dpr;
      canvas.height = window.innerHeight * dpr;
      canvas.style.width = `${window.innerWidth}px`;
      canvas.style.height = `${window.innerHeight}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();

    const colors = ['#3b82f6', '#8b5cf6', '#f59e0b', '#10b981', '#ef4444', '#ec4899', '#fde047'];
    type P = { x: number; y: number; vx: number; vy: number; size: number; color: string; rot: number; vrot: number; life: number; ttl: number; rect: boolean };
    const particles: P[] = [];
    const spawn = (ox: number, oy: number, count: number, power: number) => {
      for (let i = 0; i < count; i++) {
        const angle = -Math.PI / 2 + (Math.random() - 0.5) * (Math.PI / 2);
        const p = power * (0.6 + Math.random() * 0.8);
        particles.push({
          x: ox, y: oy,
          vx: Math.cos(angle) * p + (Math.random() - 0.5) * 4,
          vy: Math.sin(angle) * p - Math.random() * 4,
          size: 6 + Math.random() * 8,
          color: colors[Math.floor(Math.random() * colors.length)],
          rot: Math.random() * Math.PI * 2,
          vrot: (Math.random() - 0.5) * 0.3,
          life: 0,
          ttl: 220 + Math.random() * 80,
          rect: Math.random() < 0.6,
        });
      }
    };
    spawn(window.innerWidth * 0.1, window.innerHeight * 0.85, 90, 16);
    spawn(window.innerWidth * 0.9, window.innerHeight * 0.85, 90, 16);
    spawn(window.innerWidth * 0.5, window.innerHeight * 0.55, 70, 14);

    let raf = 0;
    const tick = () => {
      ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
      for (let i = particles.length - 1; i >= 0; i--) {
        const p = particles[i];
        p.vx *= 0.992;
        p.vy = p.vy * 0.992 + 0.35;
        p.x += p.vx;
        p.y += p.vy;
        p.rot += p.vrot;
        p.life++;
        const t = p.life / p.ttl;
        ctx.save();
        ctx.globalAlpha = Math.max(0, 1 - t * t);
        ctx.fillStyle = p.color;
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        if (p.rect) ctx.fillRect(-p.size / 2, -p.size / 4, p.size, p.size / 2);
        else { ctx.beginPath(); ctx.arc(0, 0, p.size / 2.2, 0, Math.PI * 2); ctx.fill(); }
        ctx.restore();
        if (p.life >= p.ttl || p.y > window.innerHeight + 40) particles.splice(i, 1);
      }
      if (particles.length > 0) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    window.addEventListener('resize', resize);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', resize);
    };
  }, [trigger]);

  return <canvas ref={canvasRef} className="pointer-events-none fixed inset-0 z-[90]" aria-hidden="true" />;
}

export function Stat({ label, value, accent }: { label: string; value: string | number; accent: 'emerald' | 'red' | 'blue' | 'indigo' }) {
  const colorMap = {
    emerald: 'text-emerald-700 dark:text-emerald-300',
    red: 'text-red-600 dark:text-red-400',
    blue: 'text-blue-700 dark:text-blue-300',
    indigo: 'text-indigo-700 dark:text-indigo-300',
  } as const;
  return (
    <div className="min-w-[90px] bg-white/80 dark:bg-slate-900/60 rounded-xl px-4 py-2 border border-slate-200 dark:border-slate-700 shadow-sm">
      <p className="text-[10px] uppercase font-black text-slate-400 tracking-wider">{label}</p>
      <p className={`text-xl sm:text-2xl font-black ${colorMap[accent]}`}>{value}</p>
    </div>
  );
}

export function SectionCard({
  title, badge, accent, children,
}: {
  title: string;
  badge?: React.ReactNode;
  accent: 'blue' | 'indigo' | 'amber';
  children: React.ReactNode;
}) {
  const accentMap = {
    blue: 'border-blue-200 dark:border-blue-800 bg-blue-50/50 dark:bg-blue-950/20',
    indigo: 'border-indigo-200 dark:border-indigo-800 bg-indigo-50/50 dark:bg-indigo-950/20',
    amber: 'border-amber-200 dark:border-amber-800 bg-amber-50/50 dark:bg-amber-950/20',
  } as const;
  const titleColor = {
    blue: 'text-blue-700 dark:text-blue-300',
    indigo: 'text-indigo-700 dark:text-indigo-300',
    amber: 'text-amber-700 dark:text-amber-300',
  } as const;
  return (
    <section className={`rounded-2xl border p-4 sm:p-6 shadow-sm ${accentMap[accent]}`}>
      <div className="flex items-center justify-between gap-3 mb-4 flex-wrap">
        <h3 className={`text-xs sm:text-sm font-black uppercase tracking-widest ${titleColor[accent]}`}>{title}</h3>
        {badge && <div className="text-[11px] font-bold text-slate-500 dark:text-slate-400">{badge}</div>}
      </div>
      {children}
    </section>
  );
}

export function PathFlow({ path, variant = 'player' }: { path: string[]; variant?: 'player' | 'ai' }) {
  if (!path || path.length === 0) {
    return <p className="text-sm text-slate-400 text-center py-2">No path recorded.</p>;
  }
  const startColor = variant === 'ai' ? 'bg-indigo-600 border-indigo-500' : 'bg-blue-600 border-blue-500';
  const endColor = variant === 'ai' ? 'bg-purple-600 border-purple-500' : 'bg-green-600 border-green-500';
  const arrowColor = variant === 'ai' ? 'text-indigo-300 dark:text-indigo-700' : 'text-slate-300 dark:text-slate-600';
  return (
    <ol className="flex flex-wrap gap-1.5 sm:gap-2 items-center" aria-label="Path">
      {path.map((step, i) => (
        <li key={`${i}-${step}`} className="flex items-center gap-1.5 sm:gap-2">
          <span
            className={`px-2 sm:px-3 py-1 sm:py-1.5 rounded-lg border text-xs sm:text-sm font-bold whitespace-nowrap shadow-sm max-w-[220px] truncate
              ${i === 0 ? `${startColor} text-white` : i === path.length - 1 ? `${endColor} text-white` : 'bg-white dark:bg-slate-700 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-slate-600'}`}
            title={displayTitle(step)}
          >
            {displayTitle(step)}
          </span>
          {i < path.length - 1 && <span className={`text-sm ${arrowColor}`} aria-hidden="true">→</span>}
        </li>
      ))}
    </ol>
  );
}

export function CompareStat({ label, value, color }: { label: string; value: number; color: 'blue' | 'indigo' }) {
  const colorMap = {
    blue: 'text-blue-600 dark:text-blue-400',
    indigo: 'text-indigo-600 dark:text-indigo-400',
  } as const;
  return (
    <div className="bg-white dark:bg-slate-800 rounded-xl p-3 text-center border border-slate-200 dark:border-slate-700">
      <p className="text-[10px] uppercase font-black text-slate-400">{label}</p>
      <p className={`text-2xl font-black ${colorMap[color]}`}>{value}</p>
      <p className="text-[10px] text-slate-400">clicks</p>
    </div>
  );
}

/**
 * Shows the AI solver's state: computing (with elapsed time), a result, or a
 * failure with a retry button. Replaces the old open-ended "computing..." message.
 */
export function AiSolverStatus({
  room, onRetry, compact = false,
}: {
  room: RoomData;
  onRetry: () => void;
  compact?: boolean;
}) {
  const solving = !!room.aiSolving;
  const now = useNow(1000, solving);
  const elapsed = room.aiStartedAt ? Math.max(0, Math.floor((now - room.aiStartedAt) / 1000)) : 0;
  const slow = solving && elapsed * 1000 > SOLVER_PATIENCE_MS;
  const sol: AiSolution | null | undefined = room.aiSolution;

  if (solving) {
    return (
      <div className={`flex flex-col items-center gap-1 ${compact ? 'text-xs' : 'text-sm'}`} role="status">
        <p className="flex items-center gap-2 font-semibold text-amber-500">
          <Loader2 size={compact ? 14 : 16} className="animate-spin" />
          AI is finding the optimal path… {elapsed}s
        </p>
        {slow && (
          <p className="text-amber-600/80 dark:text-amber-400/80 text-center">
            This is taking longer than usual.
            <button type="button" onClick={onRetry} className="ml-2 underline font-bold">Try again</button>
          </p>
        )}
      </div>
    );
  }

  if (sol?.found) {
    return (
      <p className={`font-semibold text-emerald-600 dark:text-emerald-400 ${compact ? 'text-xs' : 'text-sm'}`}>
        🤖 AI solved it in {sol.clicks} click{sol.clicks === 1 ? '' : 's'} ({(sol.timeMs / 1000).toFixed(1)}s)
      </p>
    );
  }

  const reason = sol?.reason === 'timeout'
    ? 'The AI ran out of time searching.'
    : sol?.reason === 'error'
      ? 'The AI hit a temporary error.'
      : 'No path was found within the search limits.';

  return (
    <div className={`flex flex-col items-center gap-2 ${compact ? 'text-xs' : 'text-sm'}`}>
      <p className="text-slate-500 dark:text-slate-400">{reason}</p>
      <button type="button" onClick={onRetry} className="px-3 py-1 rounded-lg bg-slate-200 dark:bg-slate-700 font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-300 dark:hover:bg-slate-600 transition-colors">
        Retry AI
      </button>
    </div>
  );
}

