/**
 * Where a role sits on the India Demand board.
 *
 * A role's own `stage` is hardly ever updated (see reqHealth.ts), so the board shows whichever is
 * further along: that stage, or the furthest profile still in the running on the role.
 */
import type { PipelineStage } from '../types/staffing';

export const ROLE_STAGES: PipelineStage[] = ['Sourcing', 'Profiles Shared', 'Interview', 'Shortlisted', 'Client Round', 'Closed/Selected', 'Onboarding'];

const FROM_PROFILE: Record<string, PipelineStage> = {
  Submitted: 'Profiles Shared', Screening: 'Profiles Shared',
  'Interview Scheduled': 'Interview', Interviewed: 'Interview',
  Shortlisted: 'Shortlisted', 'Client Round': 'Client Round',
  Selected: 'Closed/Selected', 'Offer Extended': 'Closed/Selected',
};
const FILLED = new Set(['Offer Accepted', 'Joined']);
const further = (a: PipelineStage, b: PipelineStage) => (ROLE_STAGES.indexOf(b) > ROLE_STAGES.indexOf(a) ? b : a);

/** The stage the profiles alone put a role at. Filled seats count only once every seat is filled. */
export function profileStage(candidateStages: string[], positions: number): PipelineStage {
  const filled = candidateStages.filter((s) => FILLED.has(s)).length;
  if (filled > 0 && filled >= Math.max(1, positions)) return 'Onboarding';
  return candidateStages.reduce<PipelineStage>((at, s) => (FROM_PROFILE[s] ? further(at, FROM_PROFILE[s]) : at), 'Sourcing');
}

export const roleStage = (own: PipelineStage | null | undefined, fromProfiles: PipelineStage) => further(own || 'Sourcing', fromProfiles);
