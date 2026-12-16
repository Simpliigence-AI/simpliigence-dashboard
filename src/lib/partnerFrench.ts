/**
 * French UI for partner accounts (first: the Fondation de France team).
 *
 * The app has no i18n framework, so instead of touching hundreds of
 * components this translates the rendered DOM for partner sessions only:
 * every text node and the placeholder / title / aria-label attributes are
 * looked up in PARTNER_FR (exact match on the trimmed, whitespace-collapsed
 * text), plus month and weekday names inside date-only text. A
 * MutationObserver keeps it in step as React re-renders. Staff sessions
 * never start it, so their screens stay in English.
 *
 * Elements (or ancestors) with data-no-translate are left alone, as are
 * inputs, textareas, code blocks and contenteditable areas, so user-typed
 * text is never rewritten.
 */
import { PARTNER_FR } from './partnerFrDict';

const DICT = new Map<string, string>();
const DICT_CI = new Map<string, string>();
for (const [en, fr] of Object.entries(PARTNER_FR)) {
  const k = norm(en);
  DICT.set(k, fr);
  if (!DICT_CI.has(k.toLowerCase())) DICT_CI.set(k.toLowerCase(), fr);
}

function norm(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

const MONTHS: Record<string, string> = {
  January: 'janvier', February: 'février', March: 'mars', April: 'avril', May: 'mai', June: 'juin',
  July: 'juillet', August: 'août', September: 'septembre', October: 'octobre', November: 'novembre', December: 'décembre',
  Jan: 'janv.', Feb: 'févr.', Mar: 'mars', Apr: 'avr.', Jun: 'juin', Jul: 'juil.', Aug: 'août', Sep: 'sept.', Sept: 'sept.', Oct: 'oct.', Nov: 'nov.', Dec: 'déc.',
};
const DAYS: Record<string, string> = {
  Monday: 'lundi', Tuesday: 'mardi', Wednesday: 'mercredi', Thursday: 'jeudi', Friday: 'vendredi', Saturday: 'samedi', Sunday: 'dimanche',
  Mon: 'lun.', Tue: 'mar.', Wed: 'mer.', Thu: 'jeu.', Fri: 'ven.', Sat: 'sam.', Sun: 'dim.',
};
const DATE_WORD = new RegExp(`\\b(${[...Object.keys(MONTHS), ...Object.keys(DAYS)].sort((a, b) => b.length - a.length).join('|')})\\b`, 'g');
/** Text made only of dates: numbers, month/day names, separators and am/pm. */
const DATE_ONLY = new RegExp(`^(?:[\\d\\s,.:/–—\\-·()]|AM|PM|am|pm|${[...Object.keys(MONTHS), ...Object.keys(DAYS)].join('|')})+$`);

/** Short relative-time and count phrases built from template literals. */
const PATTERNS: Array<[RegExp, (m: RegExpMatchArray) => string]> = [
  [/^(\d+)\s*m(?:in)? ago$/, (m) => `il y a ${m[1]} min`],
  [/^(\d+)\s*h ago$/, (m) => `il y a ${m[1]} h`],
  [/^(\d+)\s*d ago$/, (m) => `il y a ${m[1]} j`],
  [/^(\d+) days? ago$/, (m) => `il y a ${m[1]} jour${m[1] === '1' ? '' : 's'}`],
  [/^(\d+) hours? ago$/, (m) => `il y a ${m[1]} h`],
  [/^(\d+) minutes? ago$/, (m) => `il y a ${m[1]} min`],
  [/^just now$/i, () => "à l'instant"],
  [/^in (\d+) days?$/, (m) => `dans ${m[1]} jour${m[1] === '1' ? '' : 's'}`],
  [/^(\d+) days?$/, (m) => `${m[1]} jour${m[1] === '1' ? '' : 's'}`],
  [/^(\d+) tasks?$/, (m) => `${m[1]} tâche${m[1] === '1' ? '' : 's'}`],
  [/^(\d+) tickets?$/, (m) => `${m[1]} ticket${m[1] === '1' ? '' : 's'}`],
  [/^(\d+) open$/, (m) => `${m[1]} ouvert${m[1] === '1' ? '' : 's'}`],
  [/^(\d+) issues?$/, (m) => `${m[1]} problème${m[1] === '1' ? '' : 's'}`],
  [/^(\d+) stories$/, (m) => `${m[1]} stories`],
  [/^(\d+) features?$/, (m) => `${m[1]} fonctionnalité${m[1] === '1' ? '' : 's'}`],
  [/^(\d+) documents?$/, (m) => `${m[1]} document${m[1] === '1' ? '' : 's'}`],
  [/^(\d+) results?$/, (m) => `${m[1]} résultat${m[1] === '1' ? '' : 's'}`],
  [/^(\d+) candidates?$/, (m) => `${m[1]} candidat${m[1] === '1' ? '' : 's'}`],
  [/^(\d+) accounts?$/, (m) => `${m[1]} compte${m[1] === '1' ? '' : 's'}`],
  [/^(\d+) projects?$/, (m) => `${m[1]} projet${m[1] === '1' ? '' : 's'}`],
  [/^(\d+) calls?$/, (m) => `${m[1]} appel${m[1] === '1' ? '' : 's'}`],
  [/^(\d+) overdue$/, (m) => `${m[1]} en retard`],
  [/^(\d+) late$/, (m) => `${m[1]} en retard`],
  [/^(\d+(?:\.\d+)?) ?hrs?$/, (m) => `${m[1]} h`],
  [/^(\d+(?:\.\d+)?) pts?$/, (m) => `${m[1]} pts`],
  [/^Week of (.+)$/, (m) => `Semaine du ${translateDate(m[1])}`],
  [/^Due (.+)$/, (m) => `Échéance ${translateDate(m[1])}`],
  [/^(\d+) items?$/, (m) => `${m[1]} élément${m[1] === '1' ? '' : 's'}`],
  [/^(\d+) files?$/, (m) => `${m[1]} fichier${m[1] === '1' ? '' : 's'}`],
  // Audit trail actions from the database: "<action> (AI proposal) (stage N)".
  [/^(.+) \(stage (\d)\)$/, (m) => `${inner(m[1])} (étape ${m[2]})`],
  [/^(.+) \(AI proposal\)$/, (m) => `${inner(m[1])} (proposition de l'IA)`],
  [/^Reviewer: (.+)$/, (m) => `Relecteur : ${m[1]}`],
  [/^via (manual|email|portal|api)( · .+)?$/, (m) => `via ${({ manual: 'saisie manuelle', email: 'e-mail', portal: 'portail', api: 'API' } as Record<string, string>)[m[1]]}${m[2] ?? ''}`],
  [/^ADLC Incident analysis run by (.+?) — INCOMPLETE \(output limit reached\), run it again\.$/, (m) => `Analyse d'incident ADLC lancée par ${m[1]} — INCOMPLÈTE (limite de sortie atteinte), relancez-la.`],
  [/^ADLC Incident analysis run by (.+)\.$/, (m) => `Analyse d'incident ADLC lancée par ${m[1]}.`],
];

/** Dictionary lookup for a fragment inside a pattern (falls back to the fragment). */
function inner(s: string): string {
  const k = norm(s);
  return DICT.get(k) ?? DICT_CI.get(k.toLowerCase()) ?? PATTERNS.reduce<string | null>((acc, [re, f]) => {
    if (acc != null) return acc;
    const m = k.match(re);
    return m ? f(m) : null;
  }, null) ?? s;
}

function translateDate(s: string): string {
  // "Dec 18" / "Dec 18, 2026" → "18 Dec" / "18 Dec 2026" (French order) before naming.
  const swapped = s.replace(
    /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec|January|February|March|April|June|July|August|September|October|November|December) (\d{1,2})(?:, (\d{4}))?\b/g,
    (_m, mon: string, day: string, yr?: string) => `${day} ${mon}${yr ? ` ${yr}` : ''}`,
  );
  return swapped.replace(DATE_WORD, (w) => MONTHS[w] ?? DAYS[w] ?? w);
}

/** Returns the French text, or null when there is nothing to change. */
export function toFrench(raw: string): string | null {
  const key = norm(raw);
  if (!key || !/[A-Za-z]/.test(key)) return null;
  let fr = DICT.get(key) ?? null;
  if (fr == null && key.length <= 40) fr = DICT_CI.get(key.toLowerCase()) ?? null;
  if (fr == null) {
    for (const [re, f] of PATTERNS) {
      const m = key.match(re);
      if (m) { fr = f(m); break; }
    }
  }
  if (fr == null && DATE_ONLY.test(key) && DATE_WORD.test(key)) {
    DATE_WORD.lastIndex = 0;
    fr = translateDate(key);
  }
  DATE_WORD.lastIndex = 0;
  if (fr == null || fr === key) return null;
  // Keep the original leading / trailing spaces so inline text still joins up.
  const lead = raw.match(/^\s*/)![0];
  const trail = raw.match(/\s*$/)![0];
  return lead + fr + trail;
}

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'TEXTAREA', 'CODE', 'PRE', 'NOSCRIPT', 'svg', 'SVG']);
const ATTRS = ['placeholder', 'title', 'aria-label'] as const;

function skipped(el: Element | null): boolean {
  for (let e = el; e; e = e.parentElement) {
    if (SKIP_TAGS.has(e.tagName)) return true;
    if ((e as HTMLElement).isContentEditable) return true;
    if (e.hasAttribute('data-no-translate')) return true;
  }
  return false;
}

/** Text we wrote, so our own edits don't trigger another pass. */
const written = new WeakMap<Node, string>();

function doText(node: Text) {
  const v = node.data;
  if (written.get(node) === v) return;
  if (skipped(node.parentElement)) return;
  const fr = toFrench(v);
  if (fr != null) {
    written.set(node, fr);
    node.data = fr;
  }
}

function doAttrs(el: Element) {
  for (const a of ATTRS) {
    const v = el.getAttribute(a);
    if (!v) continue;
    const fr = toFrench(v);
    if (fr != null) el.setAttribute(a, fr);
  }
}

function walk(root: Node) {
  if (root.nodeType === Node.TEXT_NODE) { doText(root as Text); return; }
  if (root.nodeType !== Node.ELEMENT_NODE && root.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return;
  if (root.nodeType === Node.ELEMENT_NODE) {
    if (skipped(root as Element)) return;
    doAttrs(root as Element);
  }
  const tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  let n: Node | null = tw.nextNode();
  while (n) {
    if (n.nodeType === Node.TEXT_NODE) doText(n as Text);
    else doAttrs(n as Element);
    n = tw.nextNode();
  }
}

let observer: MutationObserver | null = null;
let titleObserver: MutationObserver | null = null;

/** Start translating the whole page. Returns a stop function. */
export function startPartnerFrench(): () => void {
  if (observer) return stopPartnerFrench;
  document.documentElement.lang = 'fr';
  walk(document.body);
  observer = new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.type === 'characterData') doText(m.target as Text);
      else if (m.type === 'attributes') {
        const el = m.target as Element;
        if (!skipped(el)) doAttrs(el);
      } else m.addedNodes.forEach(walk);
    }
  });
  observer.observe(document.body, {
    subtree: true, childList: true, characterData: true,
    attributes: true, attributeFilter: [...ATTRS],
  });
  const titleEl = document.querySelector('title');
  const fixTitle = () => { const fr = toFrench(document.title); if (fr) document.title = fr; };
  fixTitle();
  if (titleEl) {
    titleObserver = new MutationObserver(fixTitle);
    titleObserver.observe(titleEl, { childList: true, characterData: true, subtree: true });
  }
  return stopPartnerFrench;
}

export function stopPartnerFrench() {
  observer?.disconnect();
  titleObserver?.disconnect();
  observer = null;
  titleObserver = null;
  document.documentElement.lang = 'en';
}
