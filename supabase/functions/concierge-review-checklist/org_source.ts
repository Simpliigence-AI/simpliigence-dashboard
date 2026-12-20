/**
 * Build from the org: reads the code the approved changes touch straight from a Salesforce org
 * with the logged-in session (read-only — Tooling API queries to list components, Metadata API
 * retrieve to fetch them). Works on any org, production included, because nothing is changed.
 * The retrieved files are filed on the ticket as a zip, so the code review, the deploy (meta files,
 * the rest of each LWC / Aura bundle) and later builds use the same snapshot.
 */

// @ts-expect-error esm.sh
import JSZip from 'https://esm.sh/jszip@3.10.1';
import { mdCall, API_VERSION, type CodeFile } from './build_deploy.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

export interface SfSession { instanceUrl: string; sessionId: string; username: string }
export interface OrgConn { sf: SfSession; org: Row }

export const RETRIEVE_PREFIX = 'org-retrieve-';
const BUCKET = 'ticket-attachments';
const MAX_MEMBERS = 40;

export const isProductionOrg = (org: Row) => !org.IsSandbox && !/developer edition/i.test(String(org.OrganizationType ?? ''));
export const orgLabel = (org: Row) => `${org.Name ?? 'org'} (${org.IsSandbox ? 'Sandbox' : org.OrganizationType ?? 'Production'})`;

/** One component of the org, with a path in source layout so the name pickers can match it. */
export interface OrgComponent { type: string; name: string; path: string }

async function tooling(sf: SfSession, soql: string): Promise<Row[]> {
  const out: Row[] = [];
  let url = `${sf.instanceUrl}/services/data/v${API_VERSION}/tooling/query/?q=${encodeURIComponent(soql)}`;
  for (let page = 0; page < 20 && url; page++) {
    const r = await fetch(url, { headers: { Authorization: `Bearer ${sf.sessionId}`, Accept: 'application/json' } });
    if (!r.ok) throw new Error(`Could not list the org's components: ${(await r.text()).slice(0, 200)}`);
    const j = await r.json();
    out.push(...((j.records ?? []) as Row[]));
    url = j.nextRecordsUrl ? `${sf.instanceUrl}${j.nextRecordsUrl}` : '';
  }
  return out;
}

/** The org's own (non-managed) Apex classes, triggers, LWC, Aura bundles and flows. */
export async function listOrgComponents(sf: SfSession): Promise<OrgComponent[]> {
  const q = (s: string) => tooling(sf, s).catch(() => [] as Row[]);
  const [cls, trg, lwc, aura, flows] = await Promise.all([
    tooling(sf, 'SELECT Name FROM ApexClass WHERE NamespacePrefix = null'),
    q('SELECT Name FROM ApexTrigger WHERE NamespacePrefix = null'),
    q('SELECT DeveloperName FROM LightningComponentBundle WHERE NamespacePrefix = null'),
    q('SELECT DeveloperName FROM AuraDefinitionBundle WHERE NamespacePrefix = null'),
    q('SELECT DeveloperName FROM FlowDefinition WHERE NamespacePrefix = null'),
  ]);
  return [
    ...cls.map((r) => ({ type: 'ApexClass', name: r.Name, path: `classes/${r.Name}.cls` })),
    ...trg.map((r) => ({ type: 'ApexTrigger', name: r.Name, path: `triggers/${r.Name}.trigger` })),
    ...lwc.map((r) => ({ type: 'LightningComponentBundle', name: r.DeveloperName, path: `lwc/${r.DeveloperName}/${r.DeveloperName}.js` })),
    ...aura.map((r) => ({ type: 'AuraDefinitionBundle', name: r.DeveloperName, path: `aura/${r.DeveloperName}/${r.DeveloperName}.cmp` })),
    ...flows.map((r) => ({ type: 'Flow', name: r.DeveloperName, path: `flows/${r.DeveloperName}.flow` })),
  ].filter((c) => c.name);
}

/**
 * Declarative metadata the approved changes name: custom fields written Object.Field__c (CustomField),
 * plus the record types and validation rules of those objects, so picklist and layout-free changes
 * (values, record type availability, rules) can be built and deployed like code.
 */
export async function declarativeTargets(sf: SfSession, text: string): Promise<OrgComponent[]> {
  const fields = new Map<string, string>();
  for (const m of text.matchAll(/\b([A-Za-z][A-Za-z0-9_]*)\.([A-Za-z][A-Za-z0-9_]*__c)\b/g)) fields.set(`${m[1]}.${m[2]}`.toLowerCase(), `${m[1]}.${m[2]}`);
  const objects = [...new Set([...fields.values()].map((f) => f.split('.')[0]))];
  const out: OrgComponent[] = [...fields.values()].map((f) => ({ type: 'CustomField', name: f, path: `objects/${f.split('.')[0]}.object` }));
  if (objects.length === 0) return out;
  const inList = objects.map((o) => `'${o.replace(/'/g, '')}'`).join(',');
  const q = async (soql: string, toolingApi: boolean) => {
    const url = `${sf.instanceUrl}/services/data/v${API_VERSION}/${toolingApi ? 'tooling/' : ''}query/?q=${encodeURIComponent(soql)}`;
    const r = await fetch(url, { headers: { Authorization: `Bearer ${sf.sessionId}`, Accept: 'application/json' } });
    return r.ok ? ((await r.json()).records ?? []) as Row[] : [];
  };
  const [rts, vrs] = await Promise.all([
    q(`SELECT DeveloperName, SobjectType FROM RecordType WHERE SobjectType IN (${inList})`, false),
    q(`SELECT ValidationName, EntityDefinition.QualifiedApiName FROM ValidationRule WHERE EntityDefinition.QualifiedApiName IN (${inList})`, true),
  ]);
  for (const r of rts) out.push({ type: 'RecordType', name: `${r.SobjectType}.${r.DeveloperName}`, path: `objects/${r.SobjectType}.object` });
  for (const v of vrs) {
    const obj = v.EntityDefinition?.QualifiedApiName;
    if (obj && v.ValidationName) out.push({ type: 'ValidationRule', name: `${obj}.${v.ValidationName}`, path: `objects/${obj}.object` });
  }
  return out;
}

const unesc = (s?: string) => (s ?? '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const tag = (xml: string, t: string) => xml.match(new RegExp(`<(?:\\w+:)?${t}>([\\s\\S]*?)</(?:\\w+:)?${t}>`))?.[1];
const xEsc = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Metadata API retrieve of the chosen components; returns the files and the zip. */
export async function retrieveFromOrg(sf: SfSession, comps: OrgComponent[]): Promise<{ files: CodeFile[]; zipB64: string; problems: string[] }> {
  const byType = new Map<string, Set<string>>();
  for (const c of comps.slice(0, MAX_MEMBERS)) {
    if (!byType.has(c.type)) byType.set(c.type, new Set());
    byType.get(c.type)!.add(c.name);
  }
  const types = [...byType].map(([t, ms]) => `<met:types>${[...ms].map((m) => `<met:members>${xEsc(m)}</met:members>`).join('')}<met:name>${t}</met:name></met:types>`).join('');
  // RetrieveRequest elements in WSDL order: apiVersion, singlePackage, unpackaged.
  const start = await mdCall(sf.instanceUrl, sf.sessionId,
    `<met:retrieve><met:retrieveRequest><met:apiVersion>${API_VERSION}</met:apiVersion><met:singlePackage>true</met:singlePackage><met:unpackaged>${types}<met:version>${API_VERSION}</met:version></met:unpackaged></met:retrieveRequest></met:retrieve>`);
  const id = tag(start, 'id');
  if (!id) throw new Error('Metadata API returned no retrieve id');
  const t0 = Date.now();
  while (Date.now() - t0 < 120_000) {
    await new Promise((res) => setTimeout(res, 3000));
    const xml = await mdCall(sf.instanceUrl, sf.sessionId,
      `<met:checkRetrieveStatus><met:asyncProcessId>${xEsc(id)}</met:asyncProcessId><met:includeZip>true</met:includeZip></met:checkRetrieveStatus>`);
    if (tag(xml, 'done') !== 'true') continue;
    const status = tag(xml, 'status') ?? '';
    if (status !== 'Succeeded') throw new Error(`Retrieve from the org ${status || 'failed'}: ${unesc(tag(xml, 'errorMessage')) || 'no detail'}`);
    const zipB64 = (tag(xml, 'zipFile') ?? '').replace(/\s+/g, '');
    const problems = [...xml.matchAll(/<(?:\w+:)?messages>([\s\S]*?)<\/(?:\w+:)?messages>/g)].map((m) => `${unesc(tag(m[1], 'fileName'))}: ${unesc(tag(m[1], 'problem'))}`);
    const zip = await JSZip.loadAsync(zipB64, { base64: true });
    const files: CodeFile[] = [];
    for (const e of Object.values(zip.files) as Row[]) {
      if (e.dir || /(^|\/)package\.xml$/.test(e.name)) continue;
      files.push({ path: String(e.name).replace(/^unpackaged\//, ''), content: await e.async('string') });
    }
    return { files, zipB64, problems };
  }
  throw new Error('Retrieve from the org is still running after 2 minutes. Build again.');
}

/** Files the retrieved snapshot on the ticket, so it can be opened and reused by the deploy. */
export async function fileSnapshot(admin: Db, ticketId: string, org: Row, zipB64: string): Promise<string> {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 13).replace('T', '-');
  const safeOrg = String(org.Name ?? 'org').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'org';
  const fileName = `${RETRIEVE_PREFIX}${safeOrg}-${stamp}.zip`;
  const id = crypto.randomUUID();
  const bytes = Uint8Array.from(atob(zipB64), (c) => c.charCodeAt(0));
  const storagePath = `${ticketId}/${id}-${fileName}`;
  const { error: upErr } = await admin.storage.from(BUCKET).upload(storagePath, bytes, { contentType: 'application/zip', upsert: false });
  if (upErr) throw new Error(`Could not save the org snapshot: ${upErr.message}`);
  const { error } = await admin.from('ticket_attachments').insert({
    id, ticket_id: ticketId, message_id: null, file_name: fileName, content_type: 'application/zip',
    size_bytes: bytes.byteLength, storage_path: storagePath, is_inline: false,
  });
  if (error) throw new Error(`Could not record the org snapshot: ${error.message}`);
  return fileName;
}
