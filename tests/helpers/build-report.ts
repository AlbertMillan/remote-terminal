/**
 * A fake build run's reply to its brief (src/server/factory/build-report.ts): every
 * criterion the prompt lists under "## Criteria" closed, every heading present.
 * '' for a prompt that asks for no report, so other steps' replies are unchanged.
 */
export function passingReport(prompt: string): string {
  if (!prompt.includes('must include this report')) return '';
  const criteria = prompt.match(/^## Criteria\n((?:- C\d+:.*\n?)+)/m)?.[1] ?? '';
  const ids = [...criteria.matchAll(/^- (C\d+):/gm)].map((m) => m[1]);
  return `

## Summary
Built it.
## Closed
${ids.map((id) => `- ${id}: done, tested`).join('\n') || 'None.'}
## Open·blocking
None.
## Unverified
None.
## Open·note
None.
## To review
None.`;
}
