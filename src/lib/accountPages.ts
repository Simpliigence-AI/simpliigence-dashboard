/**
 * Account Management data (migration 088). The content is client pricing and contacts, and this
 * repo and its built site are public: never put any of it in code, fixtures or tests.
 */
import { supabase } from './supabase';

export type AccountTone = 'ok' | 'warn' | 'bad' | 'todo';
export interface AccountSection { key: string; title: string; position: number; body_html: string }
export interface AccountPage {
  key: string; tab_label: string; name: string; position: number;
  status_label: string; status_tone: AccountTone; summary: string; as_of: string;
  sections: AccountSection[];
}

export async function loadAccountPages(): Promise<AccountPage[]> {
  const { data, error } = await supabase
    .from('account_pages')
    .select('key, tab_label, name, position, status_label, status_tone, summary, as_of, sections:account_page_sections(key, title, position, body_html)')
    .order('position');
  if (error) throw new Error(error.message);
  return ((data ?? []) as AccountPage[]).map((a) => ({ ...a, sections: [...a.sections].sort((x, y) => x.position - y.position) }));
}

/* ── Who can see the pages (migration 089). Owner only, enforced by the database. ── */

export async function loadAccountAccess(): Promise<string[]> {
  const { data, error } = await supabase.from('account_page_access').select('email').order('email');
  if (error) throw new Error(error.message);
  return (data ?? []).map((r) => r.email as string);
}

export async function addAccountAccess(email: string): Promise<void> {
  const { error } = await supabase.from('account_page_access').insert({ email: email.toLowerCase() });
  if (error) throw new Error(error.message);
}

export async function removeAccountAccess(email: string): Promise<void> {
  const { data, error } = await supabase.from('account_page_access').delete().eq('email', email).select('email');
  if (error) throw new Error(error.message);
  if (!data?.length) throw new Error('Nothing was removed. Reload and try again.');
}
