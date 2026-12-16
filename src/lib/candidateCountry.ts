/**
 * Country of a candidate, read from the free-text `location` field.
 *
 * Used by the Country filter on the Candidates page (India / US / UK / Other / Not set).
 * Pure string rules in the browser: no database change, no AI cost.
 *
 * Order matters:
 *   0. A country named in the last comma-separated part decides it.
 *   1. India first — almost all profiles are Indian, and "Hyderabad, IN" must not read as Indiana.
 *   2. An explicit country word (UK / England / USA / United States…).
 *   3. A US state code after a comma ("Dallas, TX") — before UK cities, so "Birmingham, AL" is US.
 *   4. UK cities, then US cities / states.
 *   5. Anything else that names a place is Other; empty or just "Remote" is Not set.
 */

export type CandidateCountry = 'india' | 'us' | 'uk' | 'other' | 'unknown';

export const COUNTRY_OPTIONS: { id: CandidateCountry; label: string }[] = [
  { id: 'india', label: 'India' },
  { id: 'us', label: 'US' },
  { id: 'uk', label: 'UK' },
  { id: 'other', label: 'Other countries' },
  { id: 'unknown', label: 'Location not set' },
];

const INDIA = [
  'india', 'bharat', 'bangalore', 'bengaluru', 'bengalore', 'banglore', 'mumbai', 'bombay', 'navi mumbai', 'thane',
  'chennai', 'madras', 'kolkata', 'calcutta', 'pune', 'poona', 'hyderabad', 'secunderabad', 'delhi', 'new delhi', 'ncr',
  'gurgaon', 'gurugram', 'noida', 'greater noida', 'ghaziabad', 'faridabad', 'ahmedabad', 'gandhinagar', 'kochi', 'cochin',
  'ernakulam', 'coimbatore', 'jaipur', 'indore', 'chandigarh', 'mohali', 'panchkula', 'mysore', 'mysuru', 'nagpur',
  'lucknow', 'bhubaneswar', 'bhubaneshwar', 'thiruvananthapuram', 'trivandrum', 'vadodara', 'baroda', 'visakhapatnam',
  'vizag', 'mangalore', 'mangaluru', 'surat', 'nashik', 'bhopal', 'patna', 'vijayawada', 'madurai', 'hubli', 'hubballi',
  'dharwad', 'belgaum', 'belagavi', 'ranchi', 'guwahati', 'dehradun', 'goa', 'karnataka', 'maharashtra', 'tamil nadu',
  'tamilnadu', 'telangana', 'andhra pradesh', 'andhra', 'kerala', 'gujarat', 'rajasthan', 'uttar pradesh', 'west bengal',
  'odisha', 'orissa', 'haryana', 'punjab', 'bihar', 'jharkhand', 'madhya pradesh', 'chhattisgarh', 'uttarakhand',
  'himachal pradesh', 'assam', 'cuttack', 'kozhikode', 'calicut', 'rourkela', 'raipur', 'gwalior', 'jamshedpur', 'kanpur',
  'agra', 'varanasi', 'amritsar', 'ludhiana', 'jalandhar', 'thrissur', 'kollam', 'kottayam', 'palakkad', 'kannur',
  'tirupati', 'warangal', 'guntur', 'nellore', 'salem', 'trichy', 'tiruchirappalli', 'tirunelveli', 'vellore', 'hosur',
  'erode', 'pondicherry', 'puducherry', 'udupi', 'manipal', 'davangere', 'shimoga', 'shivamogga', 'tumkur', 'kolhapur',
  'aurangabad', 'solapur', 'jodhpur', 'udaipur', 'kota', 'ajmer', 'meerut', 'allahabad', 'prayagraj', 'jabalpur',
  'rajkot', 'jammu', 'nodia', 'kodambakkam', 'kalikiri', 'srinagar', 'shimla', 'siliguri', 'durgapur', 'asansol', 'kakinada', 'rajahmundry', 'karimnagar',
];

const UK_COUNTRY = ['uk', 'u.k.', 'united kingdom', 'england', 'scotland', 'wales', 'northern ireland', 'great britain', 'britain'];
const UK_CITIES = [
  'london', 'manchester', 'birmingham', 'leeds', 'liverpool', 'glasgow', 'edinburgh', 'bristol', 'sheffield', 'nottingham',
  'leicester', 'coventry', 'reading', 'milton keynes', 'cambridge', 'oxford', 'cardiff', 'belfast', 'newcastle', 'southampton',
  'brighton', 'slough', 'swindon', 'basingstoke', 'croydon', 'watford', 'luton', 'aberdeen', 'bracknell', 'guildford',
];

const US_COUNTRY = ['usa', 'u.s.a', 'u.s.', 'us', 'united states', 'united states of america', 'america'];
const US_PLACES = [
  'new york', 'nyc', 'new jersey', 'california', 'texas', 'florida', 'illinois', 'chicago', 'dallas', 'houston', 'austin',
  'atlanta', 'boston', 'seattle', 'san francisco', 'san jose', 'los angeles', 'san diego', 'charlotte', 'phoenix', 'denver',
  'detroit', 'philadelphia', 'pittsburgh', 'minneapolis', 'columbus', 'raleigh', 'virginia', 'washington, dc',
  'washington dc', 'ohio', 'michigan', 'pennsylvania', 'massachusetts', 'north carolina', 'south carolina', 'arizona',
  'colorado', 'minnesota', 'missouri', 'st. louis', 'st louis', 'kansas', 'wisconsin', 'indianapolis', 'nashville', 'tampa',
  'orlando', 'miami', 'jersey city', 'princeton', 'edison', 'irving', 'plano', 'frisco', 'connecticut', 'maryland',
  'tennessee', 'oregon', 'portland', 'utah', 'salt lake', 'kentucky', 'louisville', 'iowa', 'nebraska', 'omaha', 'nevada',
  'las vegas', 'sacramento', 'silicon valley', 'bay area', 'cincinnati', 'cleveland', 'milwaukee', 'baltimore', 'richmond',
  'hoboken', 'newark', 'stamford', 'hartford', 'alpharetta', 'herndon', 'reston', 'mclean', 'sunnyvale', 'santa clara',
  'mountain view', 'redmond', 'bellevue', 'old bridge', 'piscataway', 'iselin', 'parsippany', 'somerset',
];
// "IN" is left out on purpose: in this data ", IN" means India, not Indiana.
const US_STATE_RE = /,\s*(al|ak|az|ar|ca|co|ct|de|fl|ga|hi|id|il|ia|ks|ky|la|me|md|ma|mi|mn|ms|mo|mt|ne|nv|nh|nj|nm|ny|nc|nd|oh|ok|or|pa|ri|sc|sd|tn|tx|ut|vt|va|wa|wv|wi|wy|dc)\b/;

// Countries other than India / US / UK. When one of these ends the location
// ("Lahore, Punjab, Pakistan"), it wins over any Indian or US place word earlier in the string.
const OTHER_COUNTRIES = [
  'pakistan', 'nepal', 'bangladesh', 'sri lanka', 'bhutan', 'maldives', 'canada', 'ireland', 'uae', 'u.a.e.', 'u.a.e',
  'united arab emirates', 'saudi arabia', 'qatar', 'oman', 'sultanate of oman', 'kuwait', 'bahrain', 'singapore', 'malaysia',
  'indonesia', 'philippines', 'thailand', 'vietnam', 'china', 'hong kong', 'taiwan', 'japan', 'korea', 'south korea',
  'australia', 'new zealand', 'germany', 'france', 'netherlands', 'nl', 'belgium', 'switzerland', 'austria', 'italy', 'spain',
  'portugal', 'poland', 'sweden', 'norway', 'denmark', 'finland', 'latvia', 'lithuania', 'estonia', 'czech republic',
  'romania', 'hungary', 'greece', 'turkey', 'albania', 'egypt', 'nigeria', 'kenya', 'south africa', 'algeria', 'morocco',
  'mexico', 'brazil', 'argentina', 'costa rica', 'colombia', 'chile', 'kazakhstan', 'lebanon', 'israel', 'europe',
];

const NOT_A_PLACE = /^(remote|anywhere|wfh|work from home|n\/?a|na|none|nil|not provided|not mentioned|-+|\.+|open|any|flexible|relocat\w*)$/;

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordRe = (list: string[]) => new RegExp(`(^|[^a-z])(${list.map(esc).sort((a, b) => b.length - a.length).join('|')})(?=[^a-z]|$)`);
const INDIA_RE = wordRe(INDIA);
const UK_COUNTRY_RE = wordRe(UK_COUNTRY);
const UK_CITY_RE = wordRe(UK_CITIES);
const US_COUNTRY_RE = wordRe(US_COUNTRY);
const US_PLACE_RE = wordRe(US_PLACES);
const LAST_PART: Record<string, CandidateCountry> = Object.fromEntries([
  ...OTHER_COUNTRIES.map((c) => [c, 'other'] as const),
  ...UK_COUNTRY.map((c) => [c, 'uk'] as const),
  ...US_COUNTRY.map((c) => [c, 'us'] as const),
  ['india', 'india'] as const,
]);

export function countryOfLocation(location: string | null | undefined): CandidateCountry {
  const l = (location || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!l) return 'unknown';
  // The last part names the country when there is one ("Lahore, Punjab, Pakistan", "Tirana, NY, Albania").
  const last = l.split(',').pop()!.replace(/\(.*?\)/g, '').trim();
  if (LAST_PART[last]) return LAST_PART[last];
  if (INDIA_RE.test(l) || /(^|,\s*)in$/.test(l)) return 'india';
  if (UK_COUNTRY_RE.test(l)) return 'uk';
  if (US_COUNTRY_RE.test(l) || US_STATE_RE.test(l)) return 'us';
  if (UK_CITY_RE.test(l)) return 'uk';
  if (US_PLACE_RE.test(l)) return 'us';
  if (NOT_A_PLACE.test(l.replace(/[()]/g, '').trim())) return 'unknown';
  return 'other';
}
