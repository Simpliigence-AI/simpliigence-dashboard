// supabase/functions/ado-sync/match.ts
var STOP = new Set("a an and are as at be by for from i in into is it its my of on or so that the their them this to via want when with".split(" "));
var SIMILAR = 0.6;
var text = (html) => String(html ?? "").replace(/<[^>]*>/g, " ").replace(/&nbsp;|&#160;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, " ").trim();
var stripKey = (title) => title.replace(/^\s*(?:\[[^\]]*\]\s*)+/, "").replace(/^\s*[a-z]{1,8}\d*(?:-\d+)+\b\s*[-–—:.]*\s*/i, "");
var wantOf = (s) => /\bi want\s+(.+?)(?:,?\s+so that\b|\.\s|\.?$)/i.exec(s)?.[1] ?? "";
function words(s) {
  const w = s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").split(" ").filter((x) => x && !STOP.has(x));
  return new Set(w.map((x) => x.length > 3 && x.endsWith("s") && !x.endsWith("ss") ? x.slice(0, -1) : x));
}
function overlap(a, b) {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  if (n < 2 && !(a.size === 1 && b.size === 1)) return 0;
  return 2 * n / (a.size + b.size);
}
function indexBoard(board) {
  const items = board.map((story) => {
    const title = text(story.title);
    const phrases = [wantOf(title) || stripKey(title), wantOf(text(story.description))].map(words).filter((s) => s.size);
    return { story, phrases };
  });
  return { items: items.filter((i) => i.phrases.length), unreadable: items.filter((i) => !i.phrases.length).length };
}
function findMatches(story, board) {
  const mine = [stripKey(text(story.title)), text(story.want)].map(words).filter((s) => s.size);
  return board.items.map((i) => ({ story: i.story, score: Math.max(0, ...mine.flatMap((a) => i.phrases.map((b) => overlap(a, b)))) })).filter((x) => x.score >= SIMILAR).sort((a, b) => b.score - a.score).slice(0, 3).map((x) => x.story);
}
export {
  findMatches,
  indexBoard
};
