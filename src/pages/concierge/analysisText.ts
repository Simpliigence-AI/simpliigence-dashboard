/** Reading the ADLC Incident analysis markdown for the ticket's summary row. Pure, no imports. */

/** First paragraph of a markdown section, as plain-ish text. */
function firstParagraph(md: string): string | null {
  const para = md.split(/\n\s*\n/).map((p) => p.trim())
    .find((p) => p && !p.startsWith('#') && !p.startsWith('>') && !/^-{3,}$/.test(p));
  return para ? para.replace(/\s+/g, ' ') : null;
}

/** The ADLC analysis opens with a bold "Summary" / "Résumé" paragraph, and has a "root cause" section. */
export function readAnalysis(md: string): { summary: string | null; rootCause: string | null } {
  const summary = firstParagraph(md)
    ?.replace(/^\*\*(Summary|Résumé)[^*]*\*\*:?\s*/i, '') ?? null;
  const m = md.match(/^#{1,3}\s*\d*\.?\s*(Retained root cause|Root cause|Cause racine[^\n]*)\s*\n([\s\S]*?)(?=^#{1,3}\s|$(?![\s\S]))/im);
  const rootCause = m ? firstParagraph(m[2]) : null;
  return { summary, rootCause };
}
