/**
 * Finds board stories that look like a Cockpit story, so a push doesn't add a second copy of
 * something the team already filed by hand. Advice only: the person pushing decides.
 */

const STOP = new Set('a an and are as at be by for from i in into is it its my of on or so that the their them this to via want when with'.split(' '));
const SIMILAR = 0.6;

const text = (html: unknown) => String(html ?? '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
/** "AB-01-Some title" → "Some title"; "[Later] Some title" → "Some title". */
const stripKey = (title: string) => title.replace(/^\s*(?:\[[^\]]*\]\s*)+/, '').replace(/^\s*[a-z]{1,8}\d*(?:-\d+)+\b\s*[-–—:.]*\s*/i, '');
/** The "I want …" part of a story sentence. */
const wantOf = (s: string) => /\bi want\s+(.+?)(?:,?\s+so that\b|\.\s|\.?$)/i.exec(s)?.[1] ?? '';

function words(s: string): Set<string> {
  const w = s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').split(' ').filter((x) => x && !STOP.has(x));
  return new Set(w.map((x) => (x.length > 3 && x.endsWith('s') && !x.endsWith('ss') ? x.slice(0, -1) : x)));
}
/** Dice overlap of two word sets, 0 to 1. One shared word is never enough unless it is all there is. */
function overlap(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  if (n < 2 && !(a.size === 1 && b.size === 1)) return 0;
  return (2 * n) / (a.size + b.size);
}

export interface BoardStory { id: number; title: string; description?: string | null; state: string }
export interface BoardIndex { items: { story: BoardStory; phrases: Set<string>[] }[]; unreadable: number }

/** `unreadable` counts board stories with nothing to compare, e.g. titled only "AB-01". */
export function indexBoard(board: BoardStory[]): BoardIndex {
  const items = board.map((story) => {
    const title = text(story.title);
    const phrases = [wantOf(title) || stripKey(title), wantOf(text(story.description))].map(words).filter((s) => s.size);
    return { story, phrases };
  });
  return { items: items.filter((i) => i.phrases.length), unreadable: items.filter((i) => !i.phrases.length).length };
}

/** Up to three board stories that look the same, closest first. */
export function findMatches(story: { title: string; want?: string | null }, board: BoardIndex): BoardStory[] {
  const mine = [stripKey(text(story.title)), text(story.want)].map(words).filter((s) => s.size);
  return board.items
    .map((i) => ({ story: i.story, score: Math.max(0, ...mine.flatMap((a) => i.phrases.map((b) => overlap(a, b)))) }))
    .filter((x) => x.score >= SIMILAR)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map((x) => x.story);
}
