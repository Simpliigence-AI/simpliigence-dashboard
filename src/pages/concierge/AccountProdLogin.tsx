/**
 * The production login for a client account with no production repo, on the account page.
 * The ADLC worker uses it only for the production steps of a support ticket (read the listed
 * components, validate, deploy, roll back), never for analysis. An account with a production repo
 * deploys through that repo's own login instead, so this is not needed there.
 * The secret goes straight to Supabase Vault (prod_login_save); only an admin or manager can save or
 * remove it, and the page shows only that one is saved, by whom and when.
 */
import { useCallback, useEffect, useState } from 'react';
import { Check, KeyRound, Loader2, Trash2 } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { Button } from '../../components/ui/Button';
import { Input, Select, Textarea } from '../../components/ui/Input';

interface Saved { login_url: string; sf_username: string; auth: 'password' | 'jwt'; saved_by: string | null; saved_at: string; last_used_at: string | null }

export function AccountProdLogin({ accountName, hasProdRepo }: { accountName: string; hasProdRepo: boolean }) {
  const [saved, setSaved] = useState<Saved | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [loginUrl, setLoginUrl] = useState('https://login.salesforce.com');
  const [username, setUsername] = useState('');
  const [auth, setAuth] = useState<'password' | 'jwt'>('jwt');
  const [password, setPassword] = useState('');
  const [token, setToken] = useState('');
  const [clientId, setClientId] = useState('');
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    const { data, error } = await supabase.from('concierge_prod_logins')
      .select('login_url, sf_username, auth, saved_by, saved_at, last_used_at')
      .eq('account_key', accountName.trim().toLowerCase()).maybeSingle();
    setSaved(error ? null : ((data ?? null) as Saved | null));
    setLoaded(true);
  }, [accountName]);
  useEffect(() => {
    const t = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(t);
  }, [load]);

  const clear = () => { setPassword(''); setToken(''); setClientId(''); setKey(''); };
  const save = async () => {
    setErr(null); setBusy(true);
    const secret = auth === 'password' ? { password, token } : { client_id: clientId.trim(), private_key: key.trim() };
    const { error } = await supabase.rpc('prod_login_save', {
      p_account_name: accountName, p_login_url: loginUrl.trim(), p_username: username.trim(), p_auth: auth, p_secret: secret,
    });
    setBusy(false);
    clear();
    if (error) { setErr(error.message); return; }
    setEditing(false);
    await load();
  };
  const remove = async () => {
    if (!window.confirm(`Remove the production login for ${accountName}?`)) return;
    setErr(null); setBusy(true);
    const { error } = await supabase.rpc('prod_login_remove', { p_account_name: accountName });
    setBusy(false);
    if (error) { setErr(error.message); return; }
    await load();
  };

  if (!loaded) return null;
  const ready = !!username.trim() && !!loginUrl.trim() && (auth === 'password' ? !!password : !!clientId.trim() && key.includes('BEGIN'));
  return (
    <div className="rounded border border-line bg-surface p-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1 text-xs font-medium text-ink"><KeyRound size={12} /> Production deploy login</span>
        <span className="text-[11px] text-muted">{hasProdRepo ? '(not needed: production deploys through the production repo)' : '(for support ticket releases)'}</span>
        {saved && !editing && (
          <span className="ml-auto flex gap-2">
            <button type="button" className="text-[11px] text-primary hover:underline" onClick={() => { setEditing(true); setLoginUrl(saved.login_url); setUsername(saved.sf_username); setAuth(saved.auth); }}>Replace</button>
            <button type="button" className="inline-flex items-center gap-0.5 text-[11px] text-red-700 hover:underline" disabled={busy} onClick={() => void remove()}><Trash2 size={11} /> Remove</button>
          </span>
        )}
      </div>
      {saved && !editing ? (
        <p className="mt-1 text-[11px] text-emerald-800">
          Saved: {saved.sf_username} at {saved.login_url} ({saved.auth === 'jwt' ? 'JWT' : 'password and security token'}), by {saved.saved_by ?? '—'} on {saved.saved_at.slice(0, 10)}
          {saved.last_used_at ? `, last used ${saved.last_used_at.slice(0, 10)}` : ''}.
          {saved.auth === 'password' && <span className="text-amber-800"> Salesforce retires password logins for the API in Summer '27: move to JWT before then.</span>}
        </p>
      ) : !editing ? (
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <p className="text-[11px] text-muted">
            None saved. Without it (and without a production repo) a released fix is deployed to production by hand.
          </p>
          <Button size="sm" variant="secondary" onClick={() => setEditing(true)}>Add the production login</Button>
        </div>
      ) : (
        <div className="mt-2 space-y-2">
          <p className="text-[11px] text-muted">
            Use a dedicated deployment user in the client's production org (API only, allowed to deploy metadata). It is used only to read the
            components being released, validate, deploy and roll back, never to analyse. The secret is stored encrypted and is never shown again.
            Only an admin or manager can save it.
          </p>
          <div className="grid grid-cols-2 gap-2">
            <Input label="Login URL" value={loginUrl} onChange={(e) => setLoginUrl(e.target.value)} placeholder="https://login.salesforce.com or My Domain" />
            <Input label="Username" value={username} onChange={(e) => setUsername(e.target.value)} placeholder="deploy@client.com" />
          </div>
          <Select label="Login type" value={auth} onChange={(e) => setAuth(e.target.value as 'password' | 'jwt')}
            options={[{ value: 'jwt', label: 'JWT (Connected App and certificate), recommended' }, { value: 'password', label: 'Password and security token (until Summer \u201927)' }]} />
          {auth === 'password' ? (
            <div className="grid grid-cols-2 gap-2">
              <Input label="Password" type="password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} />
              <Input label="Security token (if the org needs one)" type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} />
            </div>
          ) : (
            <>
              <Input label="Consumer key (Connected App)" autoComplete="off" value={clientId} onChange={(e) => setClientId(e.target.value)} />
              <Textarea label="Private key (PEM)" rows={4} autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} placeholder="-----BEGIN PRIVATE KEY-----" />
            </>
          )}
          <div className="flex gap-2">
            <Button size="sm" disabled={busy || !ready} onClick={() => void save()}>
              {busy ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />} Save the production login
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setEditing(false); clear(); setErr(null); }}>Cancel</Button>
          </div>
        </div>
      )}
      {err && <div className="mt-1 text-xs text-red-600">{err}</div>}
    </div>
  );
}
