/**
 * Where a project is on the delivery line. A stage someone set by dragging wins; otherwise it is
 * read from the plan: the first phase that isn't closed, by what its name says.
 */
import type { ZohoPipelineProject } from '../types/forecast';

export const PROJECT_STAGES = ['Plan', 'Design', 'Build', 'UAT', 'Live'] as const;
export type ProjectStage = (typeof PROJECT_STAGES)[number];

/** First match wins, so "UAT & Go-live" is UAT and "Discovery and Design" is Design. */
const RULES: [RegExp, ProjectStage][] = [
  [/\buat\b|\btest|acceptance|recette/i, 'UAT'],
  [/go.?live|deploy|déploiement|cut.?over|hypercare|steady state|production/i, 'Live'],
  [/design|conception/i, 'Design'],
  [/discovery|foundation|onboard|kick.?off|sign.?off|mobili[sz]|cadrage|assessment/i, 'Plan'],
];

export function derivedStage(p: ZohoPipelineProject, today = new Date().toISOString().slice(0, 10)): ProjectStage {
  const phases = p.phases ?? [];
  const current = phases.find((ph) => !ph.isClosed);
  if (phases.length > 0 && !current) return 'Live';
  if (p.goLiveDate && p.goLiveDate < today) return 'Live';
  if (current) return RULES.find(([re]) => re.test(current.name))?.[1] ?? 'Build';
  if ((p.status || '').toLowerCase() === 'proposed' || !p.startDate || p.startDate > today) return 'Plan';
  return 'Build';
}

export const stageOf = (p: ZohoPipelineProject): ProjectStage => p.deliveryStage ?? derivedStage(p);

const NOT_CURRENT = new Set(['archived', 'completed', 'trashed']);
export const isCurrentProject = (p: ZohoPipelineProject) => !NOT_CURRENT.has((p.status || '').trim().toLowerCase());
