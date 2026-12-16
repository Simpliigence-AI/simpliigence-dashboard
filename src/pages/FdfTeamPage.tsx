/**
 * Équipe — the Simpliigence team named in the Fondation de France proposal
 * (Raghu, 13 Dec 2026, after the call with Thomas: "remove the CVs part, just
 * add team: the people, their CVs, their availability").
 *
 * Data lives in public.fdf_team_members (migration 066), readable by
 * authorized users only; the partner can read but never edit. No rates,
 * no cost, no contact details: only role, CV summary and availability.
 * The page is written in French because its only audience is the FDF login.
 */
import { useEffect, useMemo, useState } from 'react';
import { Users, MapPin, CalendarClock, ChevronDown, ChevronUp, Award, GraduationCap, Languages, Pencil, Check, X, Loader2 } from 'lucide-react';
import { PageHeader } from '../components/shared/PageHeader';
import { Card, EmptyState } from '../components/ui';
import { supabase } from '../lib/supabase';
import { useIsPartner } from '../lib/partner';

interface CvExperience { periode: string; poste: string; client: string; points: string[] }
interface Cv {
  experiences?: CvExperience[];
  competences?: string[];
  certifications?: string[];
  formation?: string[];
  langues?: string[];
}
interface TeamMember {
  id: string;
  sort_order: number;
  full_name: string;
  initials: string;
  role_fr: string;
  group_fr: string;
  location_fr: string;
  availability_fr: string;
  availability_status: 'available' | 'planned' | 'confirm';
  summary_fr: string;
  cv: Cv;
}

const STATUS: Record<TeamMember['availability_status'], { label: string; cls: string }> = {
  available: { label: 'Disponible', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  planned: { label: 'Démarrage planifié', cls: 'bg-sky-50 text-sky-700 border-sky-200' },
  confirm: { label: 'À confirmer', cls: 'bg-amber-50 text-amber-700 border-amber-200' },
};

const GROUP_ORDER = ['Équipe terrain (Paris)', 'Développement (Bangalore)', 'Pilotage'];

export default function FdfTeamPage() {
  const isPartner = useIsPartner();
  const [rows, setRows] = useState<TeamMember[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    supabase
      .from('fdf_team_members')
      .select('id,sort_order,full_name,initials,role_fr,group_fr,location_fr,availability_fr,availability_status,summary_fr,cv')
      .order('sort_order', { ascending: true })
      .then(({ data, error: err }) => {
        if (!alive) return;
        if (err) { setError(err.message); setRows([]); return; }
        setRows((data ?? []) as TeamMember[]);
      });
    return () => { alive = false; };
  }, []);

  const groups = useMemo(() => {
    const by = new Map<string, TeamMember[]>();
    for (const r of rows ?? []) {
      const k = r.group_fr || 'Équipe';
      by.set(k, [...(by.get(k) ?? []), r]);
    }
    return [...by.entries()].sort(
      (a, b) => (GROUP_ORDER.indexOf(a[0]) + 99) % 99 - (GROUP_ORDER.indexOf(b[0]) + 99) % 99,
    );
  }, [rows]);

  const saveAvailability = async (id: string, text: string, status: TeamMember['availability_status']) => {
    const { error: err } = await supabase
      .from('fdf_team_members')
      .update({ availability_fr: text, availability_status: status, updated_at: new Date().toISOString() })
      .eq('id', id);
    if (err) { window.alert(`Enregistrement impossible : ${err.message}`); return false; }
    setRows((rs) => (rs ?? []).map((r) => (r.id === id ? { ...r, availability_fr: text, availability_status: status } : r)));
    return true;
  };

  return (
    <div className="space-y-6" data-no-translate>
      <PageHeader
        eyebrow="Fondation de France"
        tone="violet"
        title="Équipe"
        subtitle="L’équipe Simpliigence dédiée à la Fondation de France : rôles, CV et disponibilités."
      />

      {rows === null ? (
        <div className="flex items-center gap-2 text-muted text-sm"><Loader2 size={16} className="animate-spin" /> Chargement de l’équipe…</div>
      ) : error ? (
        <Card><EmptyState icon={<Users size={36} />} title="Équipe indisponible" description="L’équipe n’a pas pu être chargée. Réessayez dans un instant." /></Card>
      ) : rows.length === 0 ? (
        <Card><EmptyState icon={<Users size={36} />} title="Aucun membre pour l’instant" description="L’équipe sera publiée ici prochainement." /></Card>
      ) : (
        groups.map(([group, members]) => (
          <section key={group} className="space-y-3">
            <h2 className="text-sm font-bold uppercase tracking-wide text-muted">{group}</h2>
            <div className="grid gap-4 lg:grid-cols-2">
              {members.map((m) => (
                <MemberCard key={m.id} m={m} canEdit={!isPartner} onSave={saveAvailability} />
              ))}
            </div>
          </section>
        ))
      )}
    </div>
  );
}

function MemberCard({ m, canEdit, onSave }: {
  m: TeamMember;
  canEdit: boolean;
  onSave: (id: string, text: string, status: TeamMember['availability_status']) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(m.availability_fr);
  const [status, setStatus] = useState(m.availability_status);
  const [saving, setSaving] = useState(false);
  const st = STATUS[m.availability_status] ?? STATUS.confirm;
  const cv = m.cv ?? {};
  const hasCv = (cv.experiences?.length ?? 0) > 0 || (cv.competences?.length ?? 0) > 0;

  return (
    <div className="bg-surface rounded-2xl border border-line/70 shadow-[0_16px_48px_#0f1b2d14] p-5 flex flex-col gap-3">
      <div className="flex items-start gap-3">
        <div className="w-12 h-12 rounded-full bg-[#E2001A]/10 text-[#B00016] font-bold flex items-center justify-center flex-shrink-0">
          {m.initials || m.full_name.slice(0, 2).toUpperCase()}
        </div>
        <div className="min-w-0 flex-1">
          <div className="font-bold text-ink text-base">{m.full_name}</div>
          <div className="text-sm text-ink/80">{m.role_fr}</div>
          {m.location_fr && (
            <div className="mt-1 flex items-center gap-1 text-xs text-muted"><MapPin size={12} /> {m.location_fr}</div>
          )}
        </div>
      </div>

      {m.summary_fr && <p className="text-sm text-ink/80 leading-relaxed">{m.summary_fr}</p>}

      <div className="rounded-xl border border-line/60 bg-canvas/40 px-3 py-2">
        {editing ? (
          <div className="flex flex-col gap-2">
            <input className="w-full rounded-lg border border-line px-2 py-1 text-sm" value={text} onChange={(e) => setText(e.target.value)} />
            <div className="flex items-center gap-2">
              <select className="rounded-lg border border-line px-2 py-1 text-sm" value={status} onChange={(e) => setStatus(e.target.value as TeamMember['availability_status'])}>
                <option value="available">Disponible</option>
                <option value="planned">Démarrage planifié</option>
                <option value="confirm">À confirmer</option>
              </select>
              <button type="button" disabled={saving} className="inline-flex items-center gap-1 text-sm font-semibold text-emerald-700"
                onClick={async () => { setSaving(true); const ok = await onSave(m.id, text, status); setSaving(false); if (ok) setEditing(false); }}>
                {saving ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />} Enregistrer
              </button>
              <button type="button" className="inline-flex items-center gap-1 text-sm text-muted" onClick={() => { setEditing(false); setText(m.availability_fr); setStatus(m.availability_status); }}>
                <X size={14} /> Annuler
              </button>
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-2 text-sm">
            <CalendarClock size={15} className="text-muted flex-shrink-0" />
            <span className={`text-[11px] font-semibold border rounded-full px-2 py-0.5 ${st.cls}`}>{st.label}</span>
            <span className="text-ink/80 flex-1">{m.availability_fr}</span>
            {canEdit && (
              <button type="button" title="Modifier la disponibilité" className="text-muted hover:text-ink" onClick={() => setEditing(true)}>
                <Pencil size={14} />
              </button>
            )}
          </div>
        )}
      </div>

      {hasCv && (
        <button type="button" onClick={() => setOpen((o) => !o)} className="self-start inline-flex items-center gap-1 text-sm font-semibold text-primary hover:underline">
          {open ? <ChevronUp size={15} /> : <ChevronDown size={15} />} {open ? 'Masquer le CV' : 'Voir le CV'}
        </button>
      )}

      {open && hasCv && (
        <div className="border-t border-line/60 pt-3 space-y-4 text-sm">
          {(cv.experiences?.length ?? 0) > 0 && (
            <div className="space-y-3">
              <div className="text-xs font-bold uppercase tracking-wide text-muted">Expérience</div>
              {cv.experiences!.map((x, i) => (
                <div key={i}>
                  <div className="font-semibold text-ink">{x.poste} <span className="font-normal text-muted">· {x.client}</span></div>
                  <div className="text-xs text-muted">{x.periode}</div>
                  {x.points?.length > 0 && (
                    <ul className="mt-1 list-disc pl-5 text-ink/80 space-y-0.5">
                      {x.points.map((p, j) => <li key={j}>{p}</li>)}
                    </ul>
                  )}
                </div>
              ))}
            </div>
          )}
          {(cv.competences?.length ?? 0) > 0 && (
            <div>
              <div className="text-xs font-bold uppercase tracking-wide text-muted mb-1">Compétences</div>
              <div className="flex flex-wrap gap-1.5">
                {cv.competences!.map((c) => <span key={c} className="text-xs rounded-full bg-violet-50 text-violet-700 border border-violet-200 px-2 py-0.5">{c}</span>)}
              </div>
            </div>
          )}
          <CvList icon={<Award size={13} />} title="Certifications" items={cv.certifications} />
          <CvList icon={<GraduationCap size={13} />} title="Formation" items={cv.formation} />
          <CvList icon={<Languages size={13} />} title="Langues" items={cv.langues} />
        </div>
      )}
    </div>
  );
}

function CvList({ icon, title, items }: { icon: React.ReactNode; title: string; items?: string[] }) {
  if (!items?.length) return null;
  return (
    <div>
      <div className="text-xs font-bold uppercase tracking-wide text-muted mb-1 flex items-center gap-1">{icon} {title}</div>
      <ul className="list-disc pl-5 text-ink/80 space-y-0.5">{items.map((t) => <li key={t}>{t}</li>)}</ul>
    </div>
  );
}
