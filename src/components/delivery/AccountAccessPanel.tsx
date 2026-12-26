/** Admin panel for Account Management: the list of people who can see the page. Owner only. */
import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Button } from '../ui';
import { UserAvatar } from '../UserAvatar';
import { UserPicker } from '../UserPicker';
import { useAuthStore, lookupProfile } from '../../store/useAuthStore';
import { addAccountAccess, loadAccountAccess, removeAccountAccess } from '../../lib/accountPages';

export function AccountAccessPanel() {
  const directory = useAuthStore((s) => s.directory);
  const [emails, setEmails] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    loadAccountAccess()
      .then((e) => { if (alive) setEmails(e); })
      .catch((e: Error) => { if (alive) setError(e.message); });
    return () => { alive = false; };
  }, []);

  const run = async (change: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await change(); setEmails(await loadAccountAccess()); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };

  const add = (email: string | null) => {
    if (!email || busy) return;
    if (emails?.includes(email)) { setError(`${lookupProfile(email, directory).fullName ?? email} is already on the list.`); return; }
    void run(() => addAccountAccess(email));
  };

  return (
    <div className="text-sm text-ink">
      <p className="mb-5">Only you and the people below can see Account Management, including its client pricing. Only you can change this list.</p>
      {emails && (
        <div className="mb-6">
          <p className="font-semibold mb-1.5">Add a person</p>
          <UserPicker value={null} onChange={add} placeholder="Choose a Cockpit user" allowClear={false} size="md" disabled={busy} />
        </div>
      )}
      {error && <p role="alert" className="mb-4 text-rose">{error}</p>}
      {!emails ? (
        !error && <p className="flex items-center gap-2 text-muted"><Loader2 size={16} className="animate-spin" /> Loading the list…</p>
      ) : (
        <>
          <p className="font-semibold mb-1">People with access</p>
          {emails.length === 0 && <p className="text-muted">Nobody else yet.</p>}
          <ul className="divide-y divide-line">
            {emails.map((email) => {
              const p = lookupProfile(email, directory);
              const known = !!directory[email];
              return (
                <li key={email} className="flex items-center gap-3 py-3">
                  <UserAvatar email={email} name={p.fullName} avatarUrl={p.avatarUrl} size={32} />
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium truncate">{p.fullName || email}</span>
                    <span className="block text-muted truncate">{email}</span>
                    {!known && <span className="block text-gold">Not a Cockpit user yet. Add them in Admin, Users.</span>}
                  </span>
                  <Button variant="secondary" size="sm" disabled={busy} aria-label={`Remove ${p.fullName || email}`}
                    onClick={() => void run(() => removeAccountAccess(email))}>Remove</Button>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </div>
  );
}
