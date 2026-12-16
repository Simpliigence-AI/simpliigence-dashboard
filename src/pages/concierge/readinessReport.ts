/** The readiness report of "Deep Dive from code": its shape, and a reader for older printed results. */

export interface Issue { kind: string; issue: string; evidence?: string; question?: string }
export interface ReadinessData {
  ready?: boolean;
  blocking?: Issue[];
  assessment?: {
    summary?: string; ambiguities?: string[]; missing_decisions?: string[];
    acceptance_criteria_gaps?: string[]; questions?: string[]; definition_of_ready_score?: number | null;
  };
}

export const KIND: Record<string, { label: string; tone: string }> = {
  ambiguity: { label: 'Ambiguity', tone: 'bg-sky-100 text-sky-800' },
  missing_decision: { label: 'Missing decision', tone: 'bg-amber-100 text-amber-800' },
  acceptance_criteria_gap: { label: 'Acceptance criteria gap', tone: 'bg-rose-100 text-rose-800' },
};
export const kindOf = (k: string) => KIND[k] ?? KIND[k.replace(/ /g, '_')] ?? { label: k, tone: 'bg-surface-2 text-ink' };

/** Reads the engine's printed readiness text, for results saved before the report was kept as data. */
export function parseReadinessText(text: string): ReadinessData {
  const ready = !/^NOT READY/m.test(text) && /^READY/m.test(text);
  const summary = text.match(/^Summary:\s*(.*)$/m)?.[1];
  const block = text.split(/\nBlocking issues \(these hold the story\):\n/)[1]?.split(/\n\n[A-Z][^\n]*:\n/)[0] ?? '';
  const blocking = block.split(/\n?\s{2}- (?=\[)/).map((s) => s.trim()).filter(Boolean).map((s) => {
    const m = s.match(/^\[(.+?)\]\s*([\s\S]*?)(?:\s*\((?:from the story: "([\s\S]*?)"|(the story does not say))\))?(?:\s*Ask:\s*([\s\S]*))?$/);
    if (!m) return { kind: 'note', issue: s };
    return { kind: m[1].replace(/ /g, '_'), issue: m[2].trim(), evidence: m[4] ? 'absent' : m[3]?.trim(), question: m[5]?.trim() };
  });
  const list = (h: string) => {
    const body = text.split(new RegExp(`\\n${h}:\\n`))[1]?.split(/\n\n/)[0];
    return body ? body.split('\n').map((l) => l.replace(/^\s*-\s*/, '').trim()).filter(Boolean) : undefined;
  };
  return {
    ready, blocking,
    assessment: { summary, ambiguities: list('Ambiguities'), missing_decisions: list('Missing decisions'),
      acceptance_criteria_gaps: list('Acceptance criteria gaps'), questions: list('Questions for the BA') },
  };
}

