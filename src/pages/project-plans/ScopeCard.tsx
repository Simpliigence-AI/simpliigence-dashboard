/**
 * The signed scope: what the SOW includes and excludes. The AI reads it when it
 * writes user stories and other documents.
 */
import { useState } from 'react';
import { ChevronDown, ChevronRight, Loader2, Pencil, ShieldCheck, AlertTriangle } from 'lucide-react';
import { Button } from '../../components/ui';
import { useDeliveryStore } from '../../store/useDeliveryStore';
import { alertError, toast } from '../../lib/planToast';
import type { DeliveryProject } from '../../types/delivery';

export function ScopeCard({ project, canEdit }: { project: DeliveryProject; canEdit: boolean }) {
  const { updateScope } = useDeliveryStore.getState();
  const docs = useDeliveryStore((s) => s.documents);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [reqs, setReqs] = useState('');
  const [excl, setExcl] = useState('');
  const [saving, setSaving] = useState(false);
  const nReq = project.frozenRequirements.length;
  const nExcl = project.frozenExclusions.length;
  const frozenSow = docs.filter((d) => d.projectId === project.id && d.state === 'frozen' && (d.docType ?? '').toUpperCase().startsWith('SOW'));
  const empty = nReq === 0 && nExcl === 0 && frozenSow.length === 0;

  const startEdit = () => {
    setReqs(project.frozenRequirements.join('\n'));
    setExcl(project.frozenExclusions.join('\n'));
    setEditing(true); setOpen(true);
  };

  return (
    <div className={`rounded-xl border px-5 py-3 ${empty ? 'border-gold/40 bg-gold/5' : 'border-line/70 bg-surface'}`}>
      <div className="flex flex-wrap items-center gap-3">
        <button onClick={() => setOpen((v) => !v)} className="inline-flex items-center gap-2 text-sm font-semibold text-ink">
          {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
          {empty ? <AlertTriangle size={15} className="text-gold" /> : <ShieldCheck size={15} className="text-green" />}
          Signed scope
        </button>
        <span className="text-sm text-muted">
          {nReq} requirement{nReq === 1 ? '' : 's'} · {nExcl} exclusion{nExcl === 1 ? '' : 's'} · {frozenSow.length ? `SOW: ${frozenSow.map((d) => d.name).join(', ')}` : 'no frozen SOW'}
        </span>
        {canEdit && !editing && <button onClick={startEdit} className="ml-auto inline-flex items-center gap-1 text-sm font-semibold text-muted hover:text-ink"><Pencil size={13} /> Edit scope</button>}
      </div>
      {empty && !open && (
        <p className="mt-1 text-xs text-gold">No signed scope yet. Add the SOW’s requirements and exclusions, or mark the signed SOW PDF Frozen below.</p>
      )}
      {open && !editing && (
        <div className="mt-3 grid gap-4 md:grid-cols-2 text-sm">
          <ScopeList title="In scope" items={project.frozenRequirements} />
          <ScopeList title="Excluded" items={project.frozenExclusions} />
        </div>
      )}
      {editing && (
        <div className="mt-3 space-y-3">
          <div className="grid gap-4 md:grid-cols-2">
            <label className="text-xs font-semibold uppercase tracking-wide text-muted">In scope — one per line
              <textarea value={reqs} onChange={(e) => setReqs(e.target.value)} rows={10}
                className="mt-1 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm font-normal normal-case tracking-normal text-ink" />
            </label>
            <label className="text-xs font-semibold uppercase tracking-wide text-muted">Excluded — one per line
              <textarea value={excl} onChange={(e) => setExcl(e.target.value)} rows={10}
                className="mt-1 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm font-normal normal-case tracking-normal text-ink" />
            </label>
          </div>
          <div className="flex gap-2">
            <Button size="sm" disabled={saving} onClick={async () => {
              setSaving(true);
              try {
                await updateScope(project.id, { frozenRequirements: reqs.split('\n'), frozenExclusions: excl.split('\n') });
                setEditing(false); toast('Scope saved', 'ok');
              } catch (err) { alertError(err); } finally { setSaving(false); }
            }}>{saving && <Loader2 size={14} className="animate-spin" />} Save scope</Button>
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>Cancel</Button>
          </div>
        </div>
      )}
    </div>
  );
}

function ScopeList({ title, items }: { title: string; items: string[] }) {
  return (
    <div>
      <div className="text-[11px] font-semibold uppercase tracking-wide text-muted mb-1">{title}</div>
      {items.length === 0 ? <p className="text-muted">None listed.</p> : (
        <ol className="list-decimal pl-5 space-y-0.5 text-ink">{items.map((x, i) => <li key={i}>{x}</li>)}</ol>
      )}
    </div>
  );
}
