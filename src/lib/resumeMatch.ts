/**
 * Resume matching for one requisition (India or Global).
 *
 * "Find matching resumes" ranks every profile in the candidate database against
 * the role's JD, title, location, experience and budget. It runs in the browser
 * on the profiles the staffing store already holds, so it is instant and free.
 * An optional AI re-rank (edge function match-resumes) reads the top 30 against
 * the full JD and adds a one-line reason for each.
 *
 * Score out of 100:
 *   Skills      55  shared skill pool (15) + share of the JD's skills the profile has (40)
 *   Title       15  role-title words found in the profile's title or skills
 *   Location    20  same city 20 · same country and remote 18 · same country 10 · unknown 6 · elsewhere 0
 *   Experience  10  meets the JD's minimum years 10 · within 2 years 5 · unknown 5 · well short 0
 * Budget is a flag, not a filter (few profiles carry a salary): a profile known to be
 * over the approved cost loses 10 points and says so.
 */
import type { StaffingCandidate } from '../types/staffing';
import { poolsForCandidate, poolsForRequisition, poolLabel } from './skillPools';
import {
  approvedCost, STANDARD_MARGIN_PCT, DEFAULT_FX_INR_PER_USD, DEFAULT_HOURS_PER_MONTH,
} from './margin';

export type ReqScope = 'india' | 'us';
export type Region = 'india' | 'us' | 'other' | 'unknown';

export interface MatchRequisition {
  id: string;
  scope: ReqScope;
  title: string;
  job_description?: string | null;
  location?: string | null;
  work_mode?: string | null;
  budget_per_hour_usd?: number | null;
}

export type BudgetFit = 'within' | 'over' | 'unknown';
export type LocationFit = 'same_city' | 'same_country' | 'remote_ok' | 'unknown' | 'elsewhere';

export interface ResumeMatch {
  candidate: StaffingCandidate;
  score: number;
  region: Region;
  matchedSkills: string[];
  /** Recruiter-context terms found in the profile (empty when no context was given). */
  contextMatched: string[];
  locationFit: LocationFit;
  budgetFit: BudgetFit;
  /** The candidate's expected pay, normalised to USD/hr, when it could be read. */
  expectedUsdPerHour: number | null;
  years: number | null;
  /** True when the profile is on no requisition (the unassigned pool). */
  inPool: boolean;
}

export interface MatchContext {
  pools: string[];
  jdSkills: string[];
  minYears: number | null;
  reqCity: string | null;
  reqRegion: Region;
  remote: boolean;
  /** Approved cost (budget less 30%) in USD/hr, or null without a budget. */
  approvedUsdPerHour: number | null;
}

const norm = (s: string | null | undefined) => (s || '').toLowerCase().trim();

/* ── Location ─────────────────────────────────────────────────────────── */

const CITY_ALIASES: Record<string, string> = {
  bengaluru: 'bangalore', bombay: 'mumbai', madras: 'chennai', calcutta: 'kolkata', poona: 'pune',
  gurugram: 'gurgaon', 'new delhi': 'delhi', 'navi mumbai': 'mumbai', thane: 'mumbai', secunderabad: 'hyderabad',
  noida: 'delhi', ncr: 'delhi', 'greater noida': 'delhi', trivandrum: 'thiruvananthapuram',
  'new york city': 'new york', nyc: 'new york', 'san fransisco': 'san francisco', sf: 'san francisco',
};
const INDIA_CITIES = ['bangalore', 'mumbai', 'chennai', 'kolkata', 'pune', 'hyderabad', 'delhi', 'gurgaon', 'noida',
  'ahmedabad', 'kochi', 'cochin', 'coimbatore', 'jaipur', 'indore', 'chandigarh', 'mysore', 'mysuru', 'nagpur', 'lucknow',
  'bhubaneswar', 'thiruvananthapuram', 'vadodara', 'visakhapatnam', 'mangalore', 'surat', 'nashik', 'bhopal', 'patna',
  'vijayawada', 'madurai', 'hubli', 'belgaum', 'ranchi', 'guwahati', 'dehradun', 'goa', 'karnataka', 'maharashtra',
  'tamil nadu', 'telangana', 'andhra', 'kerala', 'gujarat', 'rajasthan', 'uttar pradesh', 'west bengal', 'odisha', 'orissa',
  'haryana', 'punjab', 'cuttack', 'kozhikode', 'calicut', 'rourkela', 'raipur', 'gwalior', 'jamshedpur', 'kanpur', 'agra',
  'varanasi', 'amritsar', 'ludhiana', 'thrissur', 'tirupati', 'warangal', 'guntur', 'salem', 'trichy', 'tiruchirappalli', 'udupi'];
const US_HINTS = ['usa', 'u.s.', 'united states', 'america', 'new york', 'new jersey', 'california', 'texas', 'florida',
  'illinois', 'chicago', 'dallas', 'houston', 'austin', 'atlanta', 'boston', 'seattle', 'san francisco', 'san jose',
  'los angeles', 'charlotte', 'phoenix', 'denver', 'detroit', 'philadelphia', 'pittsburgh', 'minneapolis', 'columbus',
  'raleigh', 'virginia', 'washington, dc', 'georgia', 'ohio', 'michigan', 'pennsylvania', 'massachusetts', 'north carolina',
  'arizona', 'colorado', 'minnesota', 'missouri', 'st. louis', 'kansas', 'wisconsin', 'indianapolis', 'nashville', 'tampa',
  'orlando', 'miami', 'jersey city', 'princeton', 'edison', 'irving', 'plano', 'frisco', 'remote (us', 'est', 'pst', 'cst'];
const US_STATE_RE = /,\s*(al|ak|az|ar|ca|co|ct|de|fl|ga|hi|id|il|in|ia|ks|ky|la|me|md|ma|mi|mn|ms|mo|mt|ne|nv|nh|nj|nm|ny|nc|nd|oh|ok|or|pa|ri|sc|sd|tn|tx|ut|vt|va|wa|wv|wi|wy|dc)\b/;
const OTHER_HINTS = ['uk', 'united kingdom', 'london', 'canada', 'toronto', 'ontario', 'netherlands', 'amsterdam', 'germany',
  'dubai', 'uae', 'singapore', 'australia', 'sydney', 'melbourne', 'france', 'paris', 'ireland', 'dublin', 'belgium', 'poland',
  'mexico', 'costa rica', 'brazil', 'saudi', 'qatar', 'malaysia', 'philippines', 'sri lanka'];

const hasWord = (hay: string, w: string) => new RegExp(`(^|[^a-z])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z]|$)`).test(hay);

export function regionOf(location: string | null | undefined): Region {
  const l = norm(location);
  if (!l) return 'unknown';
  if (hasWord(l, 'india') || INDIA_CITIES.some((c) => hasWord(l, c)) || Object.keys(CITY_ALIASES).some((a) => hasWord(l, a) && INDIA_CITIES.includes(CITY_ALIASES[a]))) return 'india';
  if (l === 'in') return 'india';
  if (US_STATE_RE.test(l) || US_HINTS.some((c) => hasWord(l, c)) || /\bus[- ]based\b/.test(l)) return 'us';
  if (OTHER_HINTS.some((c) => hasWord(l, c))) return 'other';
  // Anything else that names a place we don't recognise is somewhere else; "Remote" alone says nothing.
  if (/^(remote|anywhere|wfh|work from home|global presence|n\/a|na|-)$/.test(l)) return 'unknown';
  return l.length > 2 ? 'other' : 'unknown';
}

/** First recognisable city in a free-text location, normalised ("Bengaluru, KA" → "bangalore"). */
export function cityOf(location: string | null | undefined): string | null {
  const l = norm(location);
  if (!l) return null;
  for (const [alias, city] of Object.entries(CITY_ALIASES)) if (hasWord(l, alias)) return city;
  for (const c of INDIA_CITIES) if (hasWord(l, c)) return c;
  // US / other: the part before the first comma is the city ("Dallas, TX").
  const first = l.split(/[,(/|-]/)[0].trim();
  return first && first.length > 2 && !['remote', 'india', 'usa', 'us', 'anywhere', 'wfh', 'work from home'].includes(first) ? first : null;
}

/* ── Experience ───────────────────────────────────────────────────────── */

/** Minimum years the JD asks for ("5+ years", "6-8 yrs", "minimum 7 years"). */
export function minYearsFromJd(text: string | null | undefined): number | null {
  const t = norm(text).slice(0, 12000);
  const re = /(\d{1,2})\s*(?:\+|plus)?\s*(?:-|to|–)?\s*(?:\d{1,2})?\s*\+?\s*(?:years?|yrs?)/g;
  const found: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(t))) {
    const n = Number(m[1]);
    if (n >= 1 && n <= 25) found.push(n);
  }
  if (!found.length) return null;
  // The JD's headline requirement is usually the largest "N years" figure.
  return Math.max(...found);
}

export function yearsOf(c: StaffingCandidate): number | null {
  if (c.years_of_experience != null && Number.isFinite(Number(c.years_of_experience))) return Number(c.years_of_experience);
  const m = norm(c.profile_summary).match(/(\d{1,2}(?:\.\d)?)\s*\+?\s*(?:years?|yrs?)/);
  if (m) {
    const n = Number(m[1]);
    if (n > 0 && n < 45) return n;
  }
  return null;
}

/* ── Pay ──────────────────────────────────────────────────────────────── */

/** Read an expected-pay string into USD/hr ("10-12 LPA", "₹1.2L/month", "$60/hr", "$120k"). Upper bound of a range. */
export function expectedUsdPerHour(raw: string | null | undefined): number | null {
  const s = norm(raw).replace(/,/g, '');
  if (!s || /negotiable|n\/a|^na$|not/.test(s)) return null;
  const nums = (s.match(/\d+(?:\.\d+)?/g) || []).map(Number).filter((n) => n > 0);
  if (!nums.length) return null;
  const n = Math.max(...nums);
  const fx = DEFAULT_FX_INR_PER_USD;
  const hrsYear = DEFAULT_HOURS_PER_MONTH * 12;
  if (/lpa|lakh|lac|\bl\b|\d\s*l\b/.test(s)) {
    const monthly = /month|pm|p\.m/.test(s);
    const inr = n * 100000;
    return monthly ? inr / DEFAULT_HOURS_PER_MONTH / fx : inr / hrsYear / fx;
  }
  if (/cr\b|crore/.test(s)) return (n * 1e7) / hrsYear / fx;
  if (/\$|usd|dollar/.test(s) || /\/\s*h(ou)?r|per hour|ph\b/.test(s)) {
    if (/\/\s*h(ou)?r|per hour|hourly|ph\b/.test(s) || n < 400) return n;
    if (/k\b/.test(s)) return (n * 1000) / 2080;
    return n / 2080;
  }
  if (/k\b/.test(s) && n < 1000) return (n * 1000) / 2080; // "120k" → USD annual
  if (/inr|rs|₹/.test(s) || n >= 100000) {
    return /month|pm/.test(s) || n < 600000 ? n / DEFAULT_HOURS_PER_MONTH / fx : n / hrsYear / fx;
  }
  return null;
}

/* ── JD skills ────────────────────────────────────────────────────────── */

const GENERIC_SKILLS = new Set(['communication', 'teamwork', 'leadership', 'problem solving', 'english', 'ms office',
  'microsoft office', 'excel', 'agile', 'scrum', 'jira', 'sql', 'git', 'documentation', 'testing', 'analysis',
  'management', 'development', 'design', 'support', 'training', 'reporting', 'customer service', 'time management']);

/**
 * Skills the requisition asks for: every skill name in the database that appears
 * in the role title or JD. Uses the database's own vocabulary, so it needs no list.
 */
export function jdSkillsFor(req: MatchRequisition, candidates: StaffingCandidate[], vocab?: Map<string, string>): string[] {
  const reqText = ` ${norm(req.title)} ${norm(req.job_description).slice(0, 12000)} `;
  const v = vocab ?? skillVocabulary(candidates);
  const out: string[] = [];
  for (const [k, label] of v) {
    if (k.length < 3 || GENERIC_SKILLS.has(k)) continue;
    if (hasWord(reqText, k)) out.push(label);
  }
  // Longest first, then drop ones contained in a longer one ("apex" inside "apex triggers").
  out.sort((a, b) => b.length - a.length);
  const kept: string[] = [];
  for (const s of out) if (!kept.some((k) => norm(k).includes(norm(s)))) kept.push(s);
  return kept.slice(0, 25);
}

/** Lower-cased skill → display label, for skills held by at least two profiles. */
export function skillVocabulary(candidates: StaffingCandidate[]): Map<string, string> {
  const count = new Map<string, number>();
  const label = new Map<string, string>();
  for (const c of candidates) {
    for (const s of c.skills || []) {
      const k = norm(s);
      if (!k || k.length > 40) continue;
      count.set(k, (count.get(k) || 0) + 1);
      if (!label.has(k)) label.set(k, s.trim());
    }
  }
  const out = new Map<string, string>();
  for (const [k, n] of count) if (n >= 2) out.set(k, label.get(k)!);
  return out;
}

/* ── Recruiter context ────────────────────────────────────────────────── */

const CONTEXT_STOP = new Set(['search', 'find', 'only', 'people', 'person', 'candidates', 'candidate', 'profiles', 'profile',
  'who', 'have', 'has', 'had', 'done', 'doing', 'strong', 'good', 'solid', 'deep', 'hands', 'hand', 'with', 'and', 'or', 'the',
  'for', 'in', 'on', 'of', 'a', 'an', 'to', 'at', 'experience', 'experienced', 'expertise', 'expert', 'knowledge', 'worked',
  'working', 'work', 'should', 'must', 'need', 'needs', 'want', 'wants', 'looking', 'show', 'me', 'them', 'those', 'that',
  'this', 'like', 'also', 'plus', 'least', 'more', 'than', 'years', 'year', 'yrs', 'good', 'great', 'very', 'really', 'some',
  'any', 'all', 'from', 'into', 'their', 'there', 'is', 'are', 'be', 'been', 'can', 'will', 'should', 'prefer', 'preferred',
  'preferably', 'ideally', 'background', 'skills', 'skill', 'level', 'senior', 'junior', 'please', 'not', 'no']);

/**
 * Terms to look for from the recruiter's context ("only people with strong REST and SOAP
 * integration" → REST, SOAP, integration). Skill names from the database vocabulary are kept
 * whole ("Lightning Web Components"); other words of 3+ letters are kept on their own.
 */
/** A context term is in a profile when the whole term is, or every word of a multi-word term is.
 *  Words also match with a common suffix ("REST" finds "RESTful", "API" finds "APIs"). */
export function termInProfile(profileText: string, term: string): boolean {
  const words = term.split(/\s+/).filter(Boolean);
  const one = (w: string) => new RegExp(`(^|[^a-z0-9])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(ful|s|es|api|apis)?([^a-z0-9]|$)`).test(profileText);
  if (hasWord(profileText, term)) return true;
  return words.length > 1 ? words.every(one) : one(term);
}

export function contextTerms(context: string | null | undefined, vocab?: Map<string, string>): string[] {
  const c = ` ${norm(context)} `;
  if (!c.trim()) return [];
  const out: string[] = [];
  const covered = new Set<string>();
  if (vocab) {
    const phrases: string[] = [];
    for (const [k, label] of vocab) if (k.includes(' ') && k.length >= 5 && hasWord(c, k)) phrases.push(label);
    phrases.sort((a, b) => b.length - a.length);
    for (const p of phrases) {
      if (out.some((o) => norm(o).includes(norm(p)))) continue;
      out.push(p);
      for (const w of norm(p).split(/\s+/)) covered.add(w);
    }
  }
  for (const w of c.split(/[^a-z0-9+#./-]+/)) {
    const t = w.replace(/^[./-]+|[./-]+$/g, '');
    if (t.length < 2 || CONTEXT_STOP.has(t) || covered.has(t) || /^\d+$/.test(t)) continue;
    if (t.length < 3 && !/^(ai|ml|qa|ui|ux|bi|c#|go|r)$/.test(t)) continue;
    if (!out.some((o) => norm(o) === t)) out.push(t);
  }
  return out.slice(0, 12);
}

/* ── Ranking ──────────────────────────────────────────────────────────── */

const STOP = new Set(['a', 'an', 'and', 'the', 'of', 'for', 'with', 'in', 'to', 'at', 'on', 'or', 'sr', 'jr', 'senior',
  'junior', 'lead', 'developer', 'engineer', 'consultant', 'specialist', 'associate', 'role', 'position', 'years', 'yrs',
  'exp', 'experience', 'india', 'usa', 'remote', 'hybrid', 'wfo', 'onsite', 'contract', 'fte', 'new', 'req', 'requirement',
  'technical', 'cloud', 'offshore', 'web', 'services', 'solution', 'solutions', 'systems', 'application', 'architect',
  'manager', 'project', 'director', 'sf', 'c2c', 'w2', 'only']);
const titleTokens = (s: string) => norm(s).split(/[^a-z0-9+#.]+/).filter((t) => t.length > 1 && !STOP.has(t));

const OUT_OF_RUNNING = new Set(['Joined', 'Offer Accepted']);

export function matchContext(req: MatchRequisition, candidates: StaffingCandidate[], vocab?: Map<string, string>): MatchContext {
  const remote = /remote/.test(norm(req.work_mode)) || /^remote/.test(norm(req.location));
  const locRegion = regionOf(req.location);
  const reqRegion: Region = locRegion === 'unknown' ? (req.scope === 'us' ? 'us' : 'india') : locRegion;
  const budget = Number(req.budget_per_hour_usd);
  return {
    pools: poolsForRequisition({ title: req.title, job_description: req.job_description ?? undefined }),
    jdSkills: jdSkillsFor(req, candidates, vocab),
    minYears: minYearsFromJd(req.job_description),
    reqCity: remote ? null : cityOf(req.location),
    reqRegion,
    remote,
    approvedUsdPerHour: budget > 0 ? approvedCost(budget, STANDARD_MARGIN_PCT) : null,
  };
}

export function matchResumes(
  req: MatchRequisition,
  candidates: StaffingCandidate[],
  opts: { limit?: number; context?: MatchContext; contextTerms?: string[] } = {},
): { context: MatchContext; matches: ResumeMatch[] } {
  const ctx = opts.context ?? matchContext(req, candidates);
  const reqPools = new Set(ctx.pools);
  const tTokens = Array.from(new Set(titleTokens(req.title)));
  const jdKeys = ctx.jdSkills.map(norm);
  const reqText = ` ${norm(req.title)} ${norm(req.job_description).slice(0, 12000)} `;
  const cTerms = (opts.contextTerms || []).map(norm).filter(Boolean);
  if (!reqPools.size && !tTokens.length && !jdKeys.length && !cTerms.length) return { context: ctx, matches: [] };

  const personKey = (c: StaffingCandidate) => norm(c.email) || norm(c.phone).replace(/\D/g, '').slice(-10) || `id:${c.id}`;
  const onRole = req.scope === 'india'
    ? new Set(candidates.filter((c) => c.requisition_id === req.id).map(personKey))
    : new Set<string>();

  const best = new Map<string, ResumeMatch>();
  for (const c of candidates) {
    if (OUT_OF_RUNNING.has(c.stage)) continue;
    const key = personKey(c);
    if (onRole.has(key)) continue;
    const skills = (c.skills || []).map(norm).filter(Boolean);
    const title = norm(c.experience);
    if (!skills.length && !title) continue;
    const profileText = ` ${title} ${skills.join(' ')} ${norm(c.profile_summary).slice(0, 1500)} `;

    // Skills: pool overlap + share of JD skills the profile carries.
    let poolHit = false;
    if (reqPools.size) for (const p of poolsForCandidate(c)) if (reqPools.has(p)) { poolHit = true; break; }
    const matched: string[] = [];
    if (jdKeys.length) {
      for (let i = 0; i < jdKeys.length; i++) {
        const k = jdKeys[i];
        if (skills.some((s) => s === k || s.includes(k) || (k.includes(s) && s.length >= 4)) || hasWord(profileText, k)) {
          matched.push(ctx.jdSkills[i]);
        }
      }
    } else {
      for (let i = 0; i < skills.length && matched.length < 10; i++) {
        if (skills[i].length >= 3 && hasWord(reqText, skills[i])) matched.push((c.skills || [])[i]);
      }
    }
    let titleHits = 0;
    for (const t of tTokens) if (hasWord(` ${title} ${skills.join(' ')} `, t)) titleHits++;

    // Recruiter context: each term found in the profile's title, skills or summary.
    const contextMatched: string[] = [];
    for (let i = 0; i < cTerms.length; i++) if (termInProfile(profileText, cTerms[i])) contextMatched.push(opts.contextTerms![i]);

    // Must be anchored to the role: same skill pool, a title word, or two JD skills. One generic skill never counts.
    const anchored = poolHit || (!reqPools.size && titleHits > 0) || matched.length >= 2;
    if (!anchored) continue;

    const denom = Math.min(Math.max(jdKeys.length, 1), 10);
    const skillScore = (poolHit ? 15 : 0) + Math.min(40, Math.round((40 * Math.min(matched.length, denom)) / denom));
    const titleScore = tTokens.length ? Math.round((15 * Math.min(titleHits, tTokens.length)) / tTokens.length) : (poolHit ? 10 : 0);

    // Location.
    const region = regionOf(c.location);
    let locationFit: LocationFit;
    let locScore: number;
    if (region === 'unknown') { locationFit = 'unknown'; locScore = 6; }
    else if (region !== ctx.reqRegion) { locationFit = 'elsewhere'; locScore = 0; }
    else if (ctx.remote) { locationFit = 'remote_ok'; locScore = 18; }
    else if (ctx.reqCity && cityOf(c.location) === ctx.reqCity) { locationFit = 'same_city'; locScore = 20; }
    else { locationFit = 'same_country'; locScore = ctx.reqCity ? 10 : 16; }

    // Experience.
    const years = yearsOf(c);
    let expScore = 5;
    if (ctx.minYears != null && years != null) expScore = years >= ctx.minYears ? 10 : years >= ctx.minYears - 2 ? 5 : 0;
    else if (ctx.minYears == null && years != null) expScore = 8;

    // Budget.
    const exp = expectedUsdPerHour(c.expected_salary);
    let budgetFit: BudgetFit = 'unknown';
    if (ctx.approvedUsdPerHour != null && exp != null) budgetFit = exp <= ctx.approvedUsdPerHour * 1.02 ? 'within' : 'over';

    const base = Math.max(0, Math.min(100, skillScore + titleScore + locScore + expScore - (budgetFit === 'over' ? 10 : 0)));
    // With recruiter context, context coverage carries 45% of the score, so it reorders the list.
    const score = cTerms.length
      ? Math.round(base * 0.55 + (45 * contextMatched.length) / cTerms.length)
      : base;
    if (base < 25 && !contextMatched.length) continue;

    const inPool = !c.requisition_id;
    const m: ResumeMatch = {
      candidate: c, score, region, matchedSkills: matched.slice(0, 8), contextMatched, locationFit, budgetFit,
      expectedUsdPerHour: exp, years, inPool,
    };
    const cur = best.get(key);
    if (!cur || score > cur.score || (score === cur.score && inPool && !cur.inPool)) best.set(key, m);
  }

  const matches = Array.from(best.values())
    .sort((a, b) => b.score - a.score || Number(b.inPool) - Number(a.inPool)
      || (b.candidate.updated_at || '').localeCompare(a.candidate.updated_at || ''))
    .slice(0, opts.limit ?? 150);
  return { context: ctx, matches };
}

export const LOCATION_FIT_LABEL: Record<LocationFit, string> = {
  same_city: 'Same city',
  same_country: 'Same country',
  remote_ok: 'Remote role',
  unknown: 'Location unknown',
  elsewhere: 'Other country',
};

export const describePools = (ids: string[]) => ids.map(poolLabel).join(' · ');
