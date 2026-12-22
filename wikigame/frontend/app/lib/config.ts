// Backend URL. Set NEXT_PUBLIC_BACKEND_URL in .env.local (or in your hosting provider)
// to the deployed game server, e.g. https://wikirace-api.onrender.com
export const SERVER_URL: string =
  process.env.NEXT_PUBLIC_BACKEND_URL ||
  process.env.NEXT_PUBLIC_SOCKET_URL ||
  'http://localhost:3001';

/** Wikipedia titles use underscores in URLs; show them with spaces. */
export const displayTitle = (t: string | null | undefined): string => (t ?? '').replace(/_/g, ' ');

/** Case-insensitive title comparison that ignores underscores. */
export const sameTitle = (a: string | null | undefined, b: string | null | undefined): boolean =>
  displayTitle(a).trim().toLowerCase() === displayTitle(b).trim().toLowerCase();

export const ROOM_ID_PATTERN = /^[0-9]{3,10}$/;
export const USERNAME_PATTERN = /^[a-zA-Z0-9]{3,15}$/;
