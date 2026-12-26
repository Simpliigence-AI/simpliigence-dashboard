/**
 * Account Management — one tab per client account: what the work is, status, contacts, SOWs, plan,
 * hours and invoices, and meetings. Deep links: ?account=<key>&section=<key>.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Loader2 } from 'lucide-react';
import { PageHeader } from '../components/shared/PageHeader';
import { Button } from '../components/ui';
import { AccountRichText } from '../components/delivery/AccountRichText';
import { useCanRevealFinancials, useShowFinancials } from '../hooks/usePageAccess';
import { useFinancialsRevealStore } from '../store/useFinancialsRevealStore';
import { loadAccountPages, type AccountPage, type AccountTone } from '../lib/accountPages';
import './account-management.css';

const DOT: Record<AccountTone, string> = { ok: 'bg-emerald-500', warn: 'bg-amber-500', bad: 'bg-rose-500', todo: 'bg-slate-400' };
const PILL: Record<AccountTone, string> = { ok: 'done', warn: 'prog', bad: 'late', todo: 'todo' };
const fmtDay = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });

/** Pricing runs through every section, so the whole page follows the "Financials hidden" toggle. */
export default function AccountManagementPage() {
  const show = useShowFinancials();
  const canReveal = useCanRevealFinancials();
  const reveal = useFinancialsRevealStore((s) => s.reveal);
  if (show) return <Accounts />;
  return (
    <div>
      <PageHeader title="Account Management" />
      <p className="text-[0.9375rem] text-ink mb-4 max-w-2xl">
        {canReveal
          ? 'These pages contain client pricing, so they stay hidden while financials are hidden.'
          : 'These pages contain client pricing. You need financials access to open them.'}
      </p>
      {canReveal && <Button onClick={reveal}>Show financials</Button>}
    </div>
  );
}

function Accounts() {
  const [params, setParams] = useSearchParams();
  const [pages, setPages] = useState<AccountPage[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const tabs = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let alive = true;
    loadAccountPages()
      .then((p) => { if (alive) { setPages(p); setError(null); } })
      .catch((e: Error) => { if (alive) setError(e.message); });
    return () => { alive = false; };
  }, [attempt]);

  const account = pages?.find((p) => p.key === params.get('account')) ?? pages?.[0];
  const section = params.get('section');

  const open = useCallback((key: string, sec?: string) => {
    setParams(sec ? { account: key, section: sec } : { account: key }, { replace: true });
    if (sec) document.getElementById(`${key}-${sec}`)?.scrollIntoView();
  }, [setParams]);
  const jump = useCallback((id: string) => { const [key, sec] = id.split('-'); open(key, sec); }, [open]);

  // A shared link to a section scrolls there once the content is in.
  const accountKey = account?.key;
  useEffect(() => {
    if (accountKey && section) document.getElementById(`${accountKey}-${section}`)?.scrollIntoView();
  }, [accountKey, section]);

  const onKey = (e: React.KeyboardEvent) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!step || !pages || !account) return;
    e.preventDefault();
    const next = pages[(pages.indexOf(account) + step + pages.length) % pages.length];
    open(next.key);
    tabs.current?.querySelector<HTMLElement>(`#acct-tab-${next.key}`)?.focus();
  };

  return (
    <div>
      <PageHeader title="Account Management" />
      {error ? (
        <div className="text-sm text-ink" role="alert">
          <p className="mb-3">The accounts could not be loaded: {error}</p>
          <Button onClick={() => setAttempt((n) => n + 1)}>Try again</Button>
        </div>
      ) : !pages ? (
        <div className="flex items-center gap-2 py-16 text-sm text-muted"><Loader2 size={16} className="animate-spin" /> Loading accounts…</div>
      ) : !account ? (
        <p className="text-sm text-muted">No accounts to show. This page needs admin access with financials turned on.</p>
      ) : (
        <>
          <div ref={tabs} role="tablist" aria-label="Accounts" onKeyDown={onKey} className="flex flex-wrap gap-x-1 border-b border-line">
            {pages.map((p) => (
              <button
                key={p.key} id={`acct-tab-${p.key}`} type="button" role="tab"
                aria-selected={p === account} aria-controls="acct-panel" tabIndex={p === account ? 0 : -1}
                onClick={() => open(p.key)}
                className={`inline-flex items-center gap-2 px-4 py-2.5 -mb-px border-b-2 text-sm font-semibold ${p === account ? 'border-brand text-ink' : 'border-transparent text-muted hover:text-ink'}`}
              >
                <span className={`w-2 h-2 rounded-full ${DOT[p.status_tone]}`} aria-hidden="true" />{p.tab_label}
              </button>
            ))}
          </div>

          <div id="acct-panel" role="tabpanel" aria-labelledby={`acct-tab-${account.key}`} className="acct max-w-[1040px] pt-6" key={account.key}>
            <div className="flex flex-wrap items-center gap-3">
              <h2 className="text-2xl font-semibold text-ink">{account.name}</h2>
              <span className={`tag ${PILL[account.status_tone]}`}>{account.status_label}</span>
            </div>
            <p className="mt-2 text-base text-ink max-w-3xl leading-relaxed">{account.summary}</p>
            <p className="mt-2 text-sm text-muted">Snapshot as of {fmtDay(account.as_of)}. Internal: contains client pricing.</p>

            <nav aria-label={`${account.tab_label} sections`} className="flex flex-wrap gap-x-5 gap-y-1.5 mt-4 py-3 border-y border-line text-sm">
              {account.sections.map((s) => (
                <a key={s.key} href={`?account=${account.key}&section=${s.key}`} className="text-brand-dark hover:underline acct-link"
                  onClick={(e) => { if (e.metaKey || e.ctrlKey || e.shiftKey) return; e.preventDefault(); open(account.key, s.key); }}>{s.title}</a>
              ))}
            </nav>

            {account.sections.map((s) => (
              <section key={s.key} id={`${account.key}-${s.key}`} className="pt-9 scroll-mt-4">
                <h3 className="text-xl font-semibold text-ink mb-3">{s.title}</h3>
                <AccountRichText html={s.body_html} onJump={jump} />
              </section>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
