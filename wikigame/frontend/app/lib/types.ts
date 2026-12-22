export interface Player {
  id: string;
  username: string;
  currentArticle: string;
  history: string[];
  clicks: number;
  hintCount: number;
  points: number;
  finished: boolean;
  lost?: boolean;
  time?: number | null;
  disconnected?: boolean;
}

export interface AiSolution {
  path: string[];
  clicks: number;
  timeMs: number;
  found: boolean;
  reason?: 'no_path' | 'timeout' | 'invalid' | 'error' | null;
}

export interface FinalRank {
  id: string;
  username: string;
  clicks: number;
  finished: boolean;
  lost: boolean;
  time: number | null;
  closeness: number;
}

export interface RoomData {
  players: Record<string, Player>;
  startArticle: string;
  goalArticle: string;
  status: 'waiting' | 'playing' | 'finished';
  startTime?: number | null;
  roundEndsAt?: number | null;
  hostId: string | null;
  aiSolution?: AiSolution | null;
  aiSolving?: boolean;
  aiStartedAt?: number | null;
  finalRanking?: FinalRank[] | null;
  endReason?: string | null;
  hintMode?: 'heuristic' | 'smart';
}

export interface ChatMessage {
  username: string;
  message: string;
  timestamp: number;
}

export interface NavError {
  message: string;
  failedTargetTitle: string;
  retryable: boolean;
}

export interface ArticleSummary {
  title: string;
  extract: string;
  content_urls?: { desktop?: { page?: string } };
}
