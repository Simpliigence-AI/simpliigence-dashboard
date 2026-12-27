/**
 * Which My Time names count as project time.
 *
 * Utilization counts project hours only (Raghu + Sujatha, Dec 2026). Internal
 * options, leave, holidays, learning, presales and the demo org never count,
 * even when the entry was ticked Billable. Everything else, including
 * "Simpliigence-Internal Concierge", is a project.
 *
 * Keep in step with public.is_project_time(), which applies
 * the same rule to the check-in metrics.
 */
const NON_PROJECT = /^(internal\b.*|learning\b.*|presales\b.*|leave( \/ pto)?|holiday|simpliigence - demo org)$/;

export function isProjectTime(projectName: string | null | undefined): boolean {
  const name = (projectName ?? '').trim().toLowerCase();
  return name !== '' && !NON_PROJECT.test(name);
}
