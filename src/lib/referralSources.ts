// "How did you find us?" — single list used by the registration form, the
// Edit Diver modal, the Diver Detail panel and the server action. The stored
// values must match the CHECK constraint on divers.referral_source and the
// list inside submit_diver_registration (migration 064).
export const REFERRAL_SOURCES = [
  { value: "facebook", label: "Facebook" },
  { value: "instagram", label: "Instagram" },
  { value: "tiktok", label: "TikTok" },
  { value: "google", label: "Google" },
  { value: "friend", label: "Friend / Word of mouth" },
  { value: "hotel", label: "Hotel / Accommodation" },
  { value: "walk_in", label: "Walk-in" },
  { value: "other", label: "Other" },
] as const;

export const REFERRAL_OTHER_MAX = 200;

export function isReferralSource(v: string): boolean {
  return REFERRAL_SOURCES.some((s) => s.value === v);
}

// "Found us via" text for the Diver Detail panel; null when never answered.
export function referralLabel(source: string | null, other: string | null): string | null {
  if (!source) return null;
  const label = REFERRAL_SOURCES.find((s) => s.value === source)?.label ?? source;
  return source === "other" && other ? `${label} — ${other}` : label;
}
