// Dietary flag: computed from divers.food_allergies, never stored.
// A diver is flagged when the field has real content after trimming; empty
// and "none-like" answers are not flagged. This is the ONE place the
// none-like list lives (Divers cards and Diver Detail both use it).
const NONE_LIKE = new Set([
  "none",
  "n/a",
  "na",
  "no",
  "nothing",
  "-",
  "nil",
  // Found in real data (2026-12-18 count): a typo of "none" and a bare zero.
  "non",
  "0",
  // Longer phrasings, matched on the whole answer only ("no pork" stays flagged).
  "no allergies",
  "none known",
  "n/a (none)",
  "not applicable",
]);

// lower-case, collapse inner whitespace, drop trailing punctuation
// ("None." / "N/A!" / "no ,"), so the match ignores case and trailing marks.
function normalize(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[.,;:!?\s]+$/, "");
}

// The trimmed text to show, or null when there is nothing to flag.
export function dietaryText(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const text = raw.trim();
  if (!text) return null;
  const n = normalize(text);
  // Only punctuation left (e.g. "--", "...") is not real content either.
  if (!/[\p{L}\p{N}]/u.test(n)) return null;
  if (NONE_LIKE.has(n)) return null;
  return text;
}

// Short form for badges; the full text stays available on hover / tap.
export function shortenDietary(text: string, max = 24): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}
