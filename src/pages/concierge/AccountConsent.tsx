/**
 * The client's written consent to send its code to the model provider, on the account page.
 * Optional, one-time account setup next to the repo fields. Support tickets on the account's repos
 * run without it, under the managed-services agreement (recorded as such by the worker and the
 * ADLC engine); any other Deep Dive from code still needs it for a real client (an account whose
 * name ends in "-demo" is exempt). Recorded with the existing
 * code_dive_record_consent function: the person who records it, the day, and the reference.
 */
import { useCallback, useEffect, useState } from 'react';
import { Check, Loader2, ShieldCheck } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { Button } from '../../components/ui/Button';
import { Input } from '../../components/ui/Input';

interface Consent { dd_consent_by: string | null; dd_consent_on: string | null; dd_consent_ref: string | null }

export function AccountConsent({ accountId, accountName }: { accountId: string; accountName: string }) {
  const [consent, setConsent] = useState<Consent | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [on, setOn] = useState('');
  const [ref, setRef] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const demo = accountName.trim().toLowerCase().endsWith('-demo');

  const load = useCallback(async () => {
    // select('*') so the page works on a database without the consent columns.
    const { data } = await supabase.from('concierge_accounts').select('*').eq('id', accountId).maybeSingle();
    const row = (data ?? null) as Consent | null;
    setConsent(row?.dd_consent_by ? row : null);
    setLoaded(true);
  }, [accountId]);
  useEffect(() => {
    const t = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(t);
  }, [load]);

  const save = async () => {
    setErr(null);
    if (!on) { setErr('Give the day the client gave its written consent.'); return; }
    setBusy(true);
    const { error } = await supabase.rpc('code_dive_record_consent', { p_account_name: accountName, p_on: on, p_ref: ref });
    setBusy(false);
    if (error) { setErr(error.message); return; }
    setEditing(false); setOn(''); setRef('');
    await load();
  };

  if (!loaded) return null;
  return (
    <div className="rounded border border-line bg-surface p-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-medium text-ink">Client consent to send its code to the model provider <span className="font-normal text-muted">(optional)</span></span>
        {consent && !editing && (
          <button type="button" className="ml-auto text-[11px] text-primary hover:underline" onClick={() => { setEditing(true); setOn(consent.dd_consent_on ?? ''); setRef(consent.dd_consent_ref ?? ''); }}>Change</button>
        )}
      </div>
      {consent && !editing ? (
        <p className="mt-1 inline-flex items-center gap-1 text-[11px] text-emerald-800">
          <ShieldCheck size={12} /> Recorded by {consent.dd_consent_by} on {consent.dd_consent_on}{consent.dd_consent_ref ? ` (${consent.dd_consent_ref})` : ''}.
        </p>
      ) : demo && !editing ? (
        <p className="mt-1 text-[11px] text-muted">Not needed: a "-demo" account holds invented data.</p>
      ) : (
        <>
          <p className="mt-0.5 text-[11px] text-muted">
            Good to have. Without it, support tickets run under the managed-services agreement. You are recorded as the person who records it.
          </p>
          <div className="mt-2 grid grid-cols-[150px_minmax(0,1fr)_auto] items-end gap-2">
            <Input label="Consent given on" type="date" value={on} onChange={(e) => setOn(e.target.value)} />
            <Input label="Agreement reference (optional)" value={ref} onChange={(e) => setRef(e.target.value)} placeholder="MSA 2026 clause 9" />
            <Button size="sm" disabled={busy || !on} onClick={() => void save()}>
              {busy ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />} Record consent
            </Button>
          </div>
          {editing && <button type="button" className="mt-1 text-[11px] text-muted hover:underline" onClick={() => setEditing(false)}>Cancel</button>}
          {err && <div className="mt-1 text-xs text-red-600">{err}</div>}
        </>
      )}
    </div>
  );
}
