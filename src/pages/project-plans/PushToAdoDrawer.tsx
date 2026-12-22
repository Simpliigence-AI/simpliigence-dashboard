/**
 * Check before a push. Asks for the board if the project has none, then shows what will be created or updated in Azure DevOps, which stories look
 * like ones already on the board (left out unless ticked), and which epics the board lacks
 * (created with the stories unless unticked).
 */
import { useEffect, useState } from 'react';
import { AlertTriangle, ExternalLink, Loader2, Upload } from 'lucide-react';
import { Badge, Button, Drawer } from '../../components/ui';
import { adoCall, adoTone, type PushPreview, type PushPreviewStory } from '../../lib/ado';
import { LinkEditor } from './AdoTab';

const count = (n: number) => `${n} ${n === 1 ? 'story' : 'stories'}`;

const NO_EPIC = 'No epic';

export function PushToAdoDrawer({ planId, team, areaPath, storyIds, onClose, onMapped, onPush }: {
  planId: string; team: string | null; areaPath: string | null; storyIds: string[]; onClose: () => void; onMapped: () => Promise<void>; onPush: (ids: string[], createEpics: string[]) => Promise<string | null>;
}) {
  const [preview, setPreview] = useState<PushPreview | null>(null);
  const [pushing, setPushing] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [addEpics, setAddEpics] = useState(true);
  // Bumped after the board is saved: picking the same board again leaves areaPath unchanged.
  const [checkNo, setCheckNo] = useState(0);
  const [changing, setChanging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  useEffect(() => {
    if (!areaPath) return;
    let live = true;
    adoCall<PushPreview>('push-preview', { planId, storyIds })
      .then((r) => { if (live) { setPreview(r); setPicked(Object.fromEntries(r.stories.map((s) => [s.id, !s.matches.length]))); } })
      .catch((e) => { if (live) setError((e as Error).message); });
    return () => { live = false; };
  }, [planId, areaPath, storyIds, checkNo]);

  const all = preview?.stories ?? [];
  const chosen = all.filter((s) => picked[s.id]);
  const updates = chosen.filter((s) => s.adoId).length;
  const similar = all.filter((s) => s.matches.length);
  const rest = all.filter((s) => !s.matches.length);
  // Parents are set only when a story is created.
  const noEpic = new Map<string, number>();
  for (const s of chosen) if (!s.adoId && !s.epicFound) noEpic.set(s.epic?.trim() || NO_EPIC, (noEpic.get(s.epic?.trim() || NO_EPIC) ?? 0) + 1);

  const newEpics = [...noEpic.keys()].filter((e) => e !== NO_EPIC);
  const creating = addEpics && preview?.canCreateEpics ? newEpics : [];

  const push = async () => {
    setPushing(true); setFailed(null);
    const err = await onPush(chosen.map((s) => s.id), creating);
    // On success the panel is already closed.
    if (err) { setFailed(err); setPushing(false); }
  };

  const row = (s: PushPreviewStory) => (
    <li key={s.id} className="px-3 py-2">
      <label className="flex items-start gap-2">
        <input type="checkbox" className="mt-1" checked={!!picked[s.id]} onChange={(e) => setPicked((x) => ({ ...x, [s.id]: e.target.checked }))} />
        <span className="min-w-0 flex-1 text-ink"><span className="mr-1.5 font-mono text-xs text-muted">{s.key}</span>{s.title}</span>
        <Badge variant={s.adoId ? 'info' : 'neutral'}>{s.adoId ? `Updates ${s.adoId}` : 'New'}</Badge>
      </label>
      {s.matches.map((m) => (
        <a key={m.id} href={m.url} target="_blank" rel="noopener noreferrer" className="ml-6 mt-1 flex items-center gap-2 text-xs text-muted hover:text-primary">
          <ExternalLink size={12} className="shrink-0" /><span className="min-w-0 flex-1 break-words">{m.id} {m.title}</span><Badge variant={adoTone(m.state)}>{m.state}</Badge>
        </a>
      ))}
    </li>
  );

  if (!areaPath || changing) {
    return (
      <Drawer open onClose={onClose} title="Which Azure DevOps board?" width="max-w-2xl">
        <div className="space-y-4 text-sm">
          <p className="text-muted">
            {areaPath ? <>Currently <b className="text-ink">{areaPath}</b>. Stories already pushed stay where they are.</> : `This project has no board yet. Pick the one for its ${count(storyIds.length)}; the Cockpit remembers it for this project. Your stories are saved, so you can close this and come back.`}
          </p>
          <LinkEditor planId={planId} team={team} area={areaPath} onCancel={areaPath ? () => setChanging(false) : onClose}
            onSaved={async () => { setPreview(null); setError(null); setFailed(null); await onMapped(); setCheckNo((n) => n + 1); setChanging(false); }} />
        </div>
      </Drawer>
    );
  }
  return (
    <Drawer open onClose={pushing ? () => undefined : onClose} title="Push to Azure DevOps" width="max-w-2xl">
      <div className="space-y-5 text-sm">
        <p className="text-muted">Into <b className="text-ink">{areaPath}</b> (<button type="button" className="font-semibold text-primary" onClick={() => setChanging(true)}>change board</button>). The board is shared with the team, and items can’t be deleted from the Cockpit.</p>
        {error && <p className="text-rose">{error}</p>}
        {!preview && !error && <div className="flex items-center gap-2 text-muted"><Loader2 size={14} className="animate-spin" /> Checking the board for similar stories and epics…</div>}
        {similar.length > 0 && (
          <section>
            <h3 className="flex items-center gap-1.5 font-bold text-ink"><AlertTriangle size={14} className="text-gold" /> {count(similar.length)} may already be on the board</h3>
            <p className="mt-0.5 text-xs text-muted">Left out unless you tick them. Ticking one creates a second item.</p>
            <ul className="mt-2 divide-y divide-line/50 rounded-lg border border-line">{similar.map(row)}</ul>
          </section>
        )}
        {noEpic.size > 0 && (
          <section>
            <h3 className="font-bold text-ink">Epics not on the board</h3>
            {preview?.canCreateEpics ? (
              <label className="mt-1 flex items-start gap-2">
                <input type="checkbox" className="mt-1" checked={addEpics} onChange={(e) => setAddEpics(e.target.checked)} />
                <span className="text-ink">Create {newEpics.length === 1 ? 'this epic' : 'these epics'} and file the stories under {newEpics.length === 1 ? 'it' : 'them'}
                  <span className="block text-xs text-muted">{addEpics ? 'If the board has the same epic under another name, rename that one in ADO to match first, then reopen this check.' : 'The stories will be created without a parent.'}</span>
                </span>
              </label>
            ) : <p className="mt-0.5 text-xs text-muted">These stories are created without a parent. Deploy the latest ado-sync function to have the epics created too.</p>}
            <ul className="mt-2 list-disc space-y-1 pl-5 text-ink">{[...noEpic].map(([e, n]) => <li key={e}>{e} <span className="text-muted">({count(n)})</span></li>)}</ul>
          </section>
        )}
        {rest.length > 0 && (
          <section>
            <h3 className="font-bold text-ink">{similar.length ? 'Other stories' : 'Stories'}</h3>
            <ul className="mt-2 divide-y divide-line/50 rounded-lg border border-line">{rest.map(row)}</ul>
          </section>
        )}
        {preview && (
          <p className="text-xs text-muted">
            Compared with {count(preview.boardStories)} on the board by title and “I want” text; different wording can be missed.
            {preview.unreadable > 0 ? ` ${count(preview.unreadable)} there could not be compared (the title is only an ID).` : ''}
            {updates > 0 ? ` Updating replaces the title, description, acceptance criteria, points and priority of ${updates === 1 ? 'an existing item' : `${updates} existing items`}.` : ''}
          </p>
        )}
        {failed && <div role="alert" className="break-words rounded-lg border border-rose/40 bg-rose/10 px-3 py-2 text-ink">{failed}</div>}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" disabled={pushing} onClick={onClose}>{failed ? 'Close' : 'Cancel'}</Button>
          <Button disabled={!chosen.length || pushing} onClick={push}>{pushing ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />} {pushing ? 'Pushing' : failed ? 'Try again:' : 'Push'} {count(chosen.length)}{creating.length ? ` and ${creating.length} ${creating.length === 1 ? 'epic' : 'epics'}` : ''}</Button>
        </div>
      </div>
    </Drawer>
  );
}
