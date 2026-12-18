/**
 * Transcript helpers.
 *
 * Vapi labels each line "AI:" or "User:", and Retell uses "Agent:" or "User:".
 * Debbie's own lines name the business ("Romford Emergency Plumbing & Heating"),
 * so any fallback that guesses the postcode or the emergency flag from the
 * transcript must read only what the caller said.
 */
const SPEAKER_LABEL = /(?:^|\s)(AI|Assistant|Agent|Bot|User|Customer):/gi;
const CALLER_LABELS = new Set(['user', 'customer']);

/**
 * Returns the caller's words only.
 * - '' when the transcript is empty or the caller never spoke.
 * - null when the transcript has no speaker labels, so we can't tell who spoke.
 */
export function getCallerWords(transcript: string | null | undefined): string | null {
  const text = (transcript || '').trim();
  if (!text) return '';

  const labels = [...text.matchAll(SPEAKER_LABEL)];
  if (labels.length === 0) return null;

  const parts: string[] = [];
  labels.forEach((label, i) => {
    if (!CALLER_LABELS.has(label[1].toLowerCase())) return;
    const start = (label.index ?? 0) + label[0].length;
    const end = i + 1 < labels.length ? labels[i + 1].index : text.length;
    parts.push(text.slice(start, end).trim());
  });

  return parts.join(' ').trim();
}
