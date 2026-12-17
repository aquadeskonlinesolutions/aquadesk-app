"use server";

import { revalidatePath } from "next/cache";
import { getCurrentUser } from "@/lib/dal";
import { createClient } from "@/lib/supabase/server";
import {
  autoPriceCourseMode,
  autoPricePackageMode,
  autoPriceTierMode,
  getChargeCadence,
  resolveSite,
  otherChargesForSite,
  normalizeSiteKey,
  findPackagesBySiteKey,
  resolveEquipmentCharge,
} from "./pricing";
import { computePaymentBreakdown, type PaymentInput } from "./billing";
import type { PaymentChannel } from "@/lib/payments";
import { resolveOnlineChannel } from "@/lib/paymentChannels";
import { loadAddonTotals } from "@/lib/addons";
import { loadPaymentConfig, loadInvoiceForVisit, loadDeposits, type Deposit } from "./data";
import { buildInvoiceEmailHtml } from "./invoiceEmailHtml";
import { getResendClient, RESEND_FROM_EMAIL } from "@/lib/email/resend";
import { ageOn, birthdayError } from "@/lib/age";
import { isReferralSource, REFERRAL_OTHER_MAX } from "@/lib/referralSources";

// Same +8h-shift-then-read-UTC-fields trick already used in reports/data.ts,
// dashboard/data.ts, and office.ts — a plain `new Date().toISOString()`
// slice reads the *server's* UTC calendar date, which for a Manila-run
// business is the wrong day for roughly a third of every 24 hours (any
// deposit entered between 12:00am–7:59am Manila time would otherwise get
// filed under the previous calendar day, making it look missing from that
// day's Settlement report).
function manilaTodayStr(): string {
  return new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export type ProfileFormFields = {
  firstName: string;
  lastName: string;
  certificationLevel: string;
  loggedDives: number;
  lastDiveDate: string;
  nitroxCertified: boolean;
  email: string;
  whatsapp: string;
  accommodation: string;
  foodAllergies: string;
  // "" = not answered. referralSourceOther only kept when source is "other".
  referralSource: string;
  referralSourceOther: string;
  hasDiveInsurance: boolean | null;
  insuranceProvider: string;
  insurancePolicyNumber: string;
  emergencyContactName: string;
  emergencyContactPhone: string;
  emergencyContactRelationship: string;
  emergencyContactWhatsapp: string;
  emergencyContactEmail: string;
  // "YYYY-MM-DD", or "" to clear. divers.birthday is the single source of
  // truth (registration writes the same column).
  birthday: string;
};

export async function saveDiverProfile(
  diverId: string,
  fields: ProfileFormFields,
): Promise<{ error?: string; age?: number | null; isMinor?: boolean }> {
  const user = await getCurrentUser();
  const supabase = await createClient();

  const birthday = fields.birthday.trim();
  const birthdayProblem = birthdayError(birthday);
  if (birthdayProblem) return { error: birthdayProblem };
  // Last Dive Date: "" (clear) or a real YYYY-MM-DD calendar date — no
  // Feb 30, no free text. Same calendar check as birthdayError.
  if (fields.lastDiveDate) {
    if (typeof fields.lastDiveDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(fields.lastDiveDate)) {
      return { error: "Enter a valid last dive date." };
    }
    const [y, m, d] = fields.lastDiveDate.split("-").map(Number);
    const check = new Date(Date.UTC(2000, m - 1, d));
    check.setUTCFullYear(y);
    if (y < 1 || check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) {
      return { error: "Enter a valid last dive date." };
    }
  }
  // "Today" is the Asia/Manila date, so a dive earlier today counts even
  // between 00:00 and 08:00 Manila.
  if (fields.lastDiveDate && fields.lastDiveDate > manilaTodayStr()) {
    return { error: "Last dive date can't be in the future." };
  }

  // "How did you find us?" — must be on the list (the database CHECK also
  // enforces it); the typed text only applies to "Other", trimmed, max 200.
  const referralSource = typeof fields.referralSource === "string" ? fields.referralSource.trim() : "";
  if (referralSource && !isReferralSource(referralSource)) {
    return { error: "Choose a valid option for how the diver found us." };
  }
  const referralOther =
    referralSource === "other" ? (fields.referralSourceOther ?? "").trim().slice(0, REFERRAL_OTHER_MAX) : "";

  // Registration also stores two values derived from the birthday:
  // divers.age (shown on the staff crew page) and divers.is_minor (Minor
  // banner/badge). When the birthday changes here, both are recalculated
  // (Manila date) so nothing disagrees; on clear, age is cleared and
  // is_minor is left as it was (nothing to recalculate from). Untouched
  // when the birthday didn't change, so other edits behave as before.
  const { data: current } = await supabase
    .from("divers")
    .select("birthday, age, is_minor")
    .eq("id", diverId)
    .eq("dive_center_id", user.diveCenterId)
    .maybeSingle();
  if (!current) return { error: "Diver not found." };

  const birthdayChanged = (current.birthday ?? "") !== birthday;
  const newAge = birthday ? ageOn(birthday) : null;
  const birthdayUpdate = birthdayChanged
    ? birthday
      ? { birthday, age: newAge, is_minor: (newAge as number) < 18 }
      : { birthday: null, age: null }
    : {};

  const { error } = await supabase
    .from("divers")
    .update({
      ...birthdayUpdate,
      first_name: fields.firstName.trim(),
      last_name: fields.lastName.trim(),
      certification_level: fields.certificationLevel,
      logged_dives: fields.loggedDives,
      last_dive_date: fields.lastDiveDate || null,
      nitrox_certified: fields.nitroxCertified,
      email: fields.email.trim() || null,
      whatsapp: fields.whatsapp.trim() || null,
      accommodation: fields.accommodation.trim() || null,
      food_allergies: fields.foodAllergies.trim() || null,
      referral_source: referralSource || null,
      referral_source_other: referralOther || null,
      has_dive_insurance: fields.hasDiveInsurance,
      insurance_provider: fields.hasDiveInsurance ? fields.insuranceProvider.trim() || null : null,
      insurance_policy_number: fields.hasDiveInsurance ? fields.insurancePolicyNumber.trim() || null : null,
      emergency_contact_name: fields.emergencyContactName.trim() || null,
      emergency_contact_phone: fields.emergencyContactPhone.trim() || null,
      emergency_contact_relationship: fields.emergencyContactRelationship.trim() || null,
      emergency_contact_whatsapp: fields.emergencyContactWhatsapp.trim() || null,
      emergency_contact_email: fields.emergencyContactEmail.trim() || null,
    })
    .eq("id", diverId)
    .eq("dive_center_id", user.diveCenterId);

  if (error) return { error: error.message };
  revalidatePath(`/diver-form/${diverId}`);
  return birthdayChanged
    ? { age: newAge, isMinor: birthday ? (newAge as number) < 18 : !!current.is_minor }
    : {};
}

// Standardized on the at/by pair, not the plain `medical_acknowledged`
// boolean also present on this table — see the plan's medical-ack decision.
export async function acknowledgeMedical(diverId: string): Promise<{ error?: string }> {
  const user = await getCurrentUser();
  const supabase = await createClient();

  const { error } = await supabase
    .from("divers")
    .update({
      medical_acknowledged_at: new Date().toISOString(),
      medical_acknowledged_by: user.id,
    })
    .eq("id", diverId)
    .eq("dive_center_id", user.diveCenterId);

  if (error) return { error: error.message };
  revalidatePath(`/diver-form/${diverId}`);
  return {};
}

export async function getCertCardSignedUrl(certCardPath: string): Promise<{ url?: string; error?: string }> {
  await getCurrentUser();
  const supabase = await createClient();

  const { data, error } = await supabase.storage.from("cert-cards").createSignedUrl(certCardPath, 300);

  if (error || !data) return { error: error?.message ?? "Could not load cert card." };
  return { url: data.signedUrl };
}

// ── Notes ────────────────────────────────────────────────────────────────

export async function addDiverNote(diverId: string, note: string): Promise<{ error?: string }> {
  const trimmed = note.trim();
  if (!trimmed) return { error: "Note cannot be empty." };

  const user = await getCurrentUser();
  const supabase = await createClient();

  const { error } = await supabase.from("diver_notes").insert({
    dive_center_id: user.diveCenterId,
    diver_id: diverId,
    note: trimmed,
    created_by: user.id,
  });

  if (error) return { error: error.message };
  revalidatePath(`/diver-form/${diverId}`);
  return {};
}

// RLS already restricts this to owners (diver_notes_delete_owner) — the
// client only renders the button for owners too, but the real gate is here.
export async function deleteDiverNote(diverId: string, noteId: string): Promise<{ error?: string }> {
  const user = await getCurrentUser();
  const supabase = await createClient();

  const { error } = await supabase
    .from("diver_notes")
    .delete()
    .eq("id", noteId)
    .eq("dive_center_id", user.diveCenterId);

  if (error) return { error: error.message };
  revalidatePath(`/diver-form/${diverId}`);
  return {};
}

// ── Equipment ────────────────────────────────────────────────────────────
//
// equipment_requested's real shape is { items: {name, size|null, kg?}[],
// computer: boolean } — confirmed from the actual payload
// RegistrationWizard.tsx sends today, not the old app's diver-form.html
// shape (which uses a different, no-longer-relevant {type, items}
// structure). The weights item carries kg instead of size.
export type EquipmentSelection = {
  needsEquipment: boolean;
  items: { name: string; size: string | null; kg?: number | null }[];
  computer: boolean;
};

export async function saveDiverEquipment(
  diverId: string,
  selection: EquipmentSelection,
): Promise<{ error?: string }> {
  const user = await getCurrentUser();
  const supabase = await createClient();

  const { error } = await supabase
    .from("divers")
    .update({
      needs_equipment: selection.needsEquipment,
      equipment_requested: JSON.stringify({ items: selection.items, computer: selection.computer }),
    })
    .eq("id", diverId)
    .eq("dive_center_id", user.diveCenterId);

  if (error) return { error: error.message };
  // Known gap, not silently swallowed: neither this save nor the pricing
  // engine's Auto-Price (pricing.ts) computes activities.equipment_rental
  // from a diver's saved equipment selection — Auto-Price only fills
  // dive_rate/fuel/marine/shark/nitrox/15L. Equipment rental stays a plain
  // manual-entry number on the activity row for now. Matching
  // equipment_requested items against equipment_rental_rates (by name +
  // per_dive/per_day cadence, same shape as the other_charges lookups
  // already built) is real, scoped-out follow-up work, not done here.
  revalidatePath(`/diver-form/${diverId}`);
  return {};
}

// ── Visits + Activities ─────────────────────────────────────────────────

const CLOSED_BILL_ERROR = "This bill is closed. Unlock it with the billing password before changing it.";

// The database refuses activity changes on a closed/voided visit (migration
// 057); this gives the same answer up front, before a multi-row action
// starts. Returns an error message, or null when the visit is open.
async function closedVisitError(
  supabase: Awaited<ReturnType<typeof createClient>>,
  diveCenterId: string,
  visitId: string,
): Promise<string | null> {
  const { data } = await supabase
    .from("visits")
    .select("visit_status")
    .eq("id", visitId)
    .eq("dive_center_id", diveCenterId)
    .maybeSingle();
  if (!data) return "Visit not found.";
  return data.visit_status === "open" ? null : CLOSED_BILL_ERROR;
}

export async function createVisit(
  diverId: string,
  experienceType: "fun_diving" | "dive_course",
  courseRateId: string | null,
): Promise<{ error?: string; visitId?: string; updatedAt?: string }> {
  const user = await getCurrentUser();
  const supabase = await createClient();

  const { data, error } = await supabase
    .from("visits")
    .insert({
      dive_center_id: user.diveCenterId,
      diver_id: diverId,
      experience_type: experienceType,
      course_rate_id: experienceType === "dive_course" ? courseRateId : null,
      visit_status: "open",
      is_active: true,
      is_paid: false,
    })
    .select("id, updated_at")
    .single();

  if (error) return { error: error.message };
  revalidatePath(`/diver-form/${diverId}`);
  return { visitId: data.id, updatedAt: data.updated_at };
}

export async function addActivityRow(
  diverId: string,
  visitId: string,
  date: string,
): Promise<{ error?: string }> {
  const user = await getCurrentUser();
  const supabase = await createClient();

  const closedError = await closedVisitError(supabase, user.diveCenterId, visitId);
  if (closedError) return { error: closedError };

  // A row added while the bill is in Course mode is a course fee row
  // (migration 060) — the secretary fills in the course, rate and instructor.
  const { data: visitRow } = await supabase
    .from("visits")
    .select("experience_type")
    .eq("id", visitId)
    .eq("dive_center_id", user.diveCenterId)
    .maybeSingle();

  const { error } = await supabase.from("activities").insert({
    dive_center_id: user.diveCenterId,
    diver_id: diverId,
    visit_id: visitId,
    date,
    status: "planned",
    ...(visitRow?.experience_type === "dive_course" ? { row_type: "course_fee" } : {}),
  });

  // The database allows only one BLANK course fee row per visit: a double
  // click (or a second Add Activity before the first row is filled in) just
  // reuses the empty row that is already there.
  if (error && error.code === "23505" && visitRow?.experience_type === "dive_course") {
    revalidatePath(`/diver-form/${diverId}`);
    return {};
  }
  if (error) return { error: error.message };
  revalidatePath(`/diver-form/${diverId}`);
  return {};
}

export type ActivityFields = {
  date: string;
  diveSite: string;
  staffName: string;
  diveRate: number;
  fuelSurcharge: number;
  marineTax: number;
  sharkFee: number;
  nitroxFee: number;
  fifteenLFee: number;
  equipmentRental: number;
  addons: number;
  discount: number;
  status: "planned" | "scheduled" | "ongoing" | "completed" | "cancelled";
};

export async function saveActivityRow(
  diverId: string,
  activityId: string,
  fields: ActivityFields,
): Promise<{ error?: string }> {
  const user = await getCurrentUser();
  const supabase = await createClient();

  const { error } = await supabase
    .from("activities")
    .update({
      date: fields.date,
      dive_site: fields.diveSite.trim() || null,
      staff_name: fields.staffName.trim() || null,
      dive_rate: fields.diveRate,
      fuel_surcharge: fields.fuelSurcharge,
      marine_tax: fields.marineTax,
      shark_fee: fields.sharkFee,
      nitrox_fee: fields.nitroxFee,
      fifteen_l_fee: fields.fifteenLFee,
      equipment_rental: fields.equipmentRental,
      addons: fields.addons,
      discount: fields.discount,
      status: fields.status,
    })
    .eq("id", activityId)
    .eq("dive_center_id", user.diveCenterId);

  if (error) return { error: error.message };
  revalidatePath(`/diver-form/${diverId}`);
  return {};
}

export async function deleteActivityRow(diverId: string, activityId: string): Promise<{ error?: string }> {
  const user = await getCurrentUser();
  const supabase = await createClient();

  // A bundle row carries the saved-prices link that Remove Bundle needs —
  // deleting it by hand would leave the dives at ₱0 with no way back.
  const { data: target } = await supabase
    .from("activities")
    .select("row_type")
    .eq("id", activityId)
    .eq("dive_center_id", user.diveCenterId)
    .maybeSingle();
  if (target?.row_type === "bundle") {
    return { error: "This is a bundle row. Use Remove Bundle to take it off the bill." };
  }

  const { error } = await supabase
    .from("activities")
    .delete()
    .eq("id", activityId)
    .eq("dive_center_id", user.diveCenterId);

  if (error) return { error: error.message };
  revalidatePath(`/diver-form/${diverId}`);
  return {};
}

// Nitrox/15L are never a client-facing checkbox in this codebase (matching
// diver-form.html — there is no such checkbox in the live app either): a
// diver's per-dive tank choice is set upstream, once, by Scheduling's Boat
// Return step (schedule_diver_dive_tanks → activities.flags), and both
// this per-row path and the bulk applyChargesToVisit below read that same
// stored flag rather than any UI toggle.
function tankFlagsFromRow(flags: unknown): { wantsNitrox: boolean; wants15L: boolean } {
  const f = (flags ?? {}) as { nitrox_requested?: boolean; tank_15l_requested?: boolean };
  return { wantsNitrox: f.nitrox_requested === true, wants15L: f.tank_15l_requested === true };
}

// A site-combination that matches 0 or 2+ active packages needs a human
// pick — surfaced to the client instead of guessed at, matching
// diver-form.html's real resolvePackageGroupRates/openRateSelectModal
// (see pricing.ts's own comment: this was the one deliberately-deferred
// piece of that mechanism until now).
export type AmbiguousPackageGroup = {
  siteKey: string;
  sites: string;
  dates: string[];
  matches: { id: string; packageName: string; price: number }[];
};

// Package mode only: resolve a dive rate per site-key group before
// touching any row — a saved visit_rate_selections choice wins silently,
// then a single matching package wins silently, anything else (0 or 2+
// matches) is returned as ambiguous instead of being guessed at.
async function resolvePackageRatesByKey(
  supabase: Awaited<ReturnType<typeof createClient>>,
  diveCenterId: string,
  visitId: string,
  rows: { date: string; dive_site: string | null }[],
): Promise<{
  rateByKey: Map<string, number>;
  // Which specific package resolved each key's rate — a pure display tag
  // (see activities.package_id, migration 032), never read for pricing.
  // null for a key resolved via a custom (non-package) price.
  packageIdByKey: Map<string, string | null>;
  ambiguousGroups: AmbiguousPackageGroup[];
}> {
  const { data: selectionsRaw } = await supabase
    .from("visit_rate_selections")
    .select("site_key, package_id, custom_price")
    .eq("visit_id", visitId);
  const selections = selectionsRaw ?? [];

  const groups = new Map<string, { date: string; dive_site: string | null }[]>();
  for (const row of rows) {
    const key = normalizeSiteKey(row.dive_site ?? "");
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(row);
  }

  const rateByKey = new Map<string, number>();
  const packageIdByKey = new Map<string, string | null>();
  const ambiguousGroups: AmbiguousPackageGroup[] = [];

  for (const [key, groupRows] of groups) {
    const existing = selections.find((s) => s.site_key === key);
    if (existing) {
      if (existing.package_id) {
        const { data: pkg } = await supabase
          .from("packages")
          .select("price")
          .eq("id", existing.package_id)
          .eq("dive_center_id", diveCenterId)
          .maybeSingle();
        if (pkg) {
          rateByKey.set(key, Number(pkg.price) || 0);
          packageIdByKey.set(key, existing.package_id);
          continue;
        }
        // saved selection points at a package that no longer exists — re-ask below.
      } else if (existing.custom_price !== null) {
        rateByKey.set(key, Number(existing.custom_price));
        packageIdByKey.set(key, null);
        continue;
      }
    }

    const matches = await findPackagesBySiteKey(diveCenterId, key);
    if (matches.length === 1) {
      rateByKey.set(key, matches[0].price);
      packageIdByKey.set(key, matches[0].id);
      continue;
    }
    ambiguousGroups.push({
      siteKey: key,
      sites: groupRows[0].dive_site ?? "",
      dates: [...new Set(groupRows.map((r) => r.date))],
      matches,
    });
  }

  return { rateByKey, packageIdByKey, ambiguousGroups };
}

// The visit-level "Apply Charges" action — modeled directly on
// diver-form.html's real recalculateAllRows(), the *only* pricing-recompute
// mechanism in the live app (there is no per-row auto-price there at all,
// matching this file — per-row auto-price was a rebuild-only addition,
// since removed). Walks every non-cancelled activity in date order,
// recomputing a retroactive tier dive rate from a real running cumulative
// dive count and applying per-day charge-cadence dedup across the whole
// visit in one pass. Package mode resolves rates per site-key first — if
// any combination is ambiguous, returns it instead of writing anything for
// those rows (unambiguous rows in the same visit still get updated).
export async function applyChargesToVisit(
  diverId: string,
  visitId: string,
): Promise<{
  error?: string;
  updatedCount?: number;
  missingRateCount?: number;
  ambiguousGroups?: AmbiguousPackageGroup[];
}> {
  const user = await getCurrentUser();
  const supabase = await createClient();

  const closedError = await closedVisitError(supabase, user.diveCenterId, visitId);
  if (closedError) return { error: closedError };

  // A visit with a new-style bundle row is priced by that bundle — re-running
  // Apply Charges would put dive rates back on top of it (double charge).
  const { count: bundleRowCount } = await supabase
    .from("activities")
    .select("id", { count: "exact", head: true })
    .eq("visit_id", visitId)
    .eq("dive_center_id", user.diveCenterId)
    .eq("row_type", "bundle");
  if (bundleRowCount) {
    return { error: "This visit has a bundle applied. Remove the bundle first, then Apply Charges." };
  }

  const [{ data: visit }, { data: dc }, { data: rowsRaw }] = await Promise.all([
    supabase
      .from("visits")
      .select("experience_type, course_rate_id, mode_switched_at, course_rates(equipment_included)")
      .eq("id", visitId)
      .eq("dive_center_id", user.diveCenterId)
      .single(),
    supabase.from("dive_centers").select("pricing_mode").eq("id", user.diveCenterId).single(),
    supabase
      .from("activities")
      .select("id, date, dive_site, flags")
      .eq("visit_id", visitId)
      .eq("dive_center_id", user.diveCenterId)
      .neq("status", "cancelled")
      // Course fee rows (migration 060) and bundle rows are never repriced.
      .is("row_type", null)
      .order("date", { ascending: true })
      .order("created_at", { ascending: true })
      // Rows from the same Boat Return call (a multi-site trip) share an
      // identical date AND created_at (one now() per statement/transaction)
      // — without a final tiebreaker, Postgres's order among those tied
      // rows is unspecified and can vary between runs, which was silently
      // flipping which specific row landed in the 1-3 vs 4+ tier band on
      // successive Apply Charges runs. `id` carries no real chronological
      // meaning (gen_random_uuid(), uncorrelated with insertion order) but
      // makes the result deterministic and stable across re-runs, which is
      // the actual property needed here.
      .order("id", { ascending: true }),
  ]);

  if (!visit) return { error: "Visit not found." };
  const rows = rowsRaw ?? [];
  if (rows.length === 0) return { updatedCount: 0 };

  // An older course bill (never switched) keeps today's course pricing for its
  // unmarked rows. A bill that has been switched (migration 060) treats its
  // unmarked rows as fun dives, whatever mode it is in now.
  const isCourse = visit.experience_type === "dive_course" && !visit.mode_switched_at;
  const isPackage = !isCourse && dc?.pricing_mode === "package";
  // Days with a course fee row: no equipment is charged on those days (course
  // gear is bundled into the course by design).
  const { data: courseFeeRows } = await supabase
    .from("activities")
    .select("date")
    .eq("visit_id", visitId)
    .eq("dive_center_id", user.diveCenterId)
    .eq("row_type", "course_fee")
    .neq("status", "cancelled");
  const courseDays = new Set((courseFeeRows ?? []).map((r) => r.date));
  const cadence = isCourse ? null : await getChargeCadence(user.diveCenterId);
  const seenPerDayCharge = {
    marineTax: new Set<string>(),
    sharkFee: new Set<string>(),
    fuel: new Set<string>(),
    equipment: new Set<string>(),
  };
  // Equipment/gear inclusion is a real per-course Settings toggle
  // (course_rates.equipment_included, default true) — most courses bundle
  // it into the flat course price, but a dive center can flag a specific
  // course as gear-excluded to charge it on top. Package mode stays
  // separately all-inclusive for everyone regardless of this flag (see
  // pricing.ts's autoPricePackageMode) — only course mode reads it.
  const courseRatesJoin = (visit as { course_rates?: { equipment_included: boolean } | { equipment_included: boolean }[] | null }).course_rates;
  const courseEquipmentIncluded = Array.isArray(courseRatesJoin)
    ? (courseRatesJoin[0]?.equipment_included ?? true)
    : (courseRatesJoin?.equipment_included ?? true);
  const equipmentTotals =
    (!isCourse && !isPackage) || (isCourse && !courseEquipmentIncluded)
      ? await resolveEquipmentCharge(user.diveCenterId, diverId)
      : { perDive: 0, perDay: 0 };

  let packageRateByKey: Map<string, number> | null = null;
  let packageIdByKey: Map<string, string | null> | null = null;
  if (isPackage) {
    const resolved = await resolvePackageRatesByKey(supabase, user.diveCenterId, visitId, rows);
    if (resolved.ambiguousGroups.length > 0) {
      return { ambiguousGroups: resolved.ambiguousGroups };
    }
    packageRateByKey = resolved.rateByKey;
    packageIdByKey = resolved.packageIdByKey;
  }

  let updatedCount = 0;
  let missingRateCount = 0;
  // A course price is a single flat fee for the whole enrollment, not a
  // per-boat-trip charge — a course student going out on Kimud, then Gato,
  // then ATI during their course legitimately gets one activity row per
  // trip (same as fun diving), but only the first non-cancelled row should
  // ever carry the course price; every later row prices at 0. Previously
  // every row got the full course rate independently, multiplying a single
  // enrollment's charge by however many boat trips the student happened to
  // go on.
  let courseCharged = false;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const cumulativeDiveCount = i + 1;
    const { wantsNitrox, wants15L } = tankFlagsFromRow(row.flags);
    const diveSiteText = row.dive_site ?? "";

    let resolvedPackageId: string | null | undefined;
    let result;
    if (isCourse) {
      result = await autoPriceCourseMode(user.diveCenterId, visit.course_rate_id);
      if (courseCharged) {
        result.diveRate = 0;
      } else if (result.diveRate > 0) {
        courseCharged = true;
      }
      result.equipmentRental =
        equipmentTotals.perDive + (seenPerDayCharge.equipment.has(row.date) ? 0 : equipmentTotals.perDay);
      if (equipmentTotals.perDay > 0 && !seenPerDayCharge.equipment.has(row.date)) {
        seenPerDayCharge.equipment.add(row.date);
      }
    } else if (isPackage) {
      // All-inclusive: the package price is the whole bill for this row —
      // no separate fuel/marine/shark/equipment lines stack on top of it.
      const key = normalizeSiteKey(diveSiteText);
      const rate = packageRateByKey?.get(key);
      resolvedPackageId = packageIdByKey?.get(key);
      result = {
        diveRate: rate ?? 0,
        fuelSurcharge: 0,
        marineTax: 0,
        sharkFee: 0,
        nitroxFee: 0,
        fifteenLFee: 0,
        equipmentRental: 0,
        note: rate === undefined ? "No dive site set on this row — enter the dive rate manually." : null,
      };
    } else if (dc?.pricing_mode === "tier") {
      result = await autoPriceTierMode(user.diveCenterId, diveSiteText, cumulativeDiveCount, wantsNitrox, wants15L);
      if (courseDays.has(row.date)) {
        result.equipmentRental = 0;
      } else {
        result.equipmentRental =
          equipmentTotals.perDive + (seenPerDayCharge.equipment.has(row.date) ? 0 : equipmentTotals.perDay);
        if (equipmentTotals.perDay > 0 && !seenPerDayCharge.equipment.has(row.date)) {
          seenPerDayCharge.equipment.add(row.date);
        }
      }
    } else {
      return { error: "This dive center has no pricing mode configured yet (see Settings > Pricing & Rates)." };
    }

    if (cadence) {
      if (cadence.marineTax === "per_day") {
        if (seenPerDayCharge.marineTax.has(row.date)) result.marineTax = 0;
        else if (result.marineTax > 0) seenPerDayCharge.marineTax.add(row.date);
      }
      if (cadence.sharkFee === "per_day") {
        if (seenPerDayCharge.sharkFee.has(row.date)) result.sharkFee = 0;
        else if (result.sharkFee > 0) seenPerDayCharge.sharkFee.add(row.date);
      }
      if (cadence.fuelMedium === "per_day" || cadence.fuelHigh === "per_day") {
        if (seenPerDayCharge.fuel.has(row.date)) result.fuelSurcharge = 0;
        else if (result.fuelSurcharge > 0) seenPerDayCharge.fuel.add(row.date);
      }
    }

    if (!isCourse && result.diveRate === 0) missingRateCount++;

    const { error } = await supabase
      .from("activities")
      .update({
        dive_rate: result.diveRate,
        fuel_surcharge: result.fuelSurcharge,
        marine_tax: result.marineTax,
        shark_fee: result.sharkFee,
        nitrox_fee: result.nitroxFee,
        fifteen_l_fee: result.fifteenLFee,
        equipment_rental: result.equipmentRental,
        // Display-only tag (migration 032) — set whenever this row's package
        // resolved unambiguously, cleared (not left stale) if it resolved to
        // a custom price instead. Never read back for pricing itself.
        ...(isPackage ? { package_id: resolvedPackageId ?? null } : {}),
      })
      .eq("id", row.id)
      .eq("dive_center_id", user.diveCenterId);
    if (error) return { error: error.message };
    updatedCount++;
  }

  revalidatePath(`/diver-form/${diverId}`);
  return { updatedCount, missingRateCount };
}

// What "Apply Charges" would change on an OLDER course bill (never switched —
// migration 060). Those bills keep today's pricing: every unmarked row is
// repriced from the bill's one course rate, the first carrying it and the rest
// set to ₱0. This lets the screen warn before that happens. Course fee rows
// added in the new way are never touched and are not listed.
export async function previewLegacyCourseCharges(
  visitId: string,
): Promise<{ rows: { date: string; site: string; current: number; next: number; otherFees: number }[] }> {
  const user = await getCurrentUser();
  const supabase = await createClient();

  const { data: visit } = await supabase
    .from("visits")
    .select("experience_type, course_rate_id, mode_switched_at")
    .eq("id", visitId)
    .eq("dive_center_id", user.diveCenterId)
    .maybeSingle();
  if (!visit || visit.experience_type !== "dive_course" || visit.mode_switched_at) return { rows: [] };

  const { data: rowsRaw } = await supabase
    .from("activities")
    .select("date, dive_site, dive_rate, fuel_surcharge, marine_tax, shark_fee, nitrox_fee, fifteen_l_fee")
    .eq("visit_id", visitId)
    .eq("dive_center_id", user.diveCenterId)
    .neq("status", "cancelled")
    .is("row_type", null)
    .order("date", { ascending: true })
    .order("created_at", { ascending: true })
    .order("id", { ascending: true });

  const price = (await autoPriceCourseMode(user.diveCenterId, visit.course_rate_id)).diveRate;
  let charged = false;
  const out: { date: string; site: string; current: number; next: number; otherFees: number }[] = [];
  for (const r of rowsRaw ?? []) {
    let next = 0;
    if (!charged) {
      next = price;
      if (price > 0) charged = true;
    }
    const current = Number(r.dive_rate) || 0;
    const otherFees =
      (Number(r.fuel_surcharge) || 0) +
      (Number(r.marine_tax) || 0) +
      (Number(r.shark_fee) || 0) +
      (Number(r.nitrox_fee) || 0) +
      (Number(r.fifteen_l_fee) || 0);
    if (current !== next || otherFees > 0) {
      out.push({ date: r.date, site: r.dive_site ?? "", current, next, otherFees });
    }
  }
  return { rows: out };
}

// Switches an open bill between Fun Diving and Course (migration 060). Switching
// only changes the mode — it never adds a course fee and never reprices or
// removes a fun dive. Going to Fun can also remove the bill's course fee rows
// (only rows marked course_fee; older unmarked course rows are never removed).
export async function switchVisitMode(
  diverId: string,
  visitId: string,
  to: "fun_diving" | "dive_course",
  removeCourseFees: boolean,
): Promise<{ error?: string; removed?: number }> {
  const user = await getCurrentUser();
  const supabase = await createClient();

  const closedError = await closedVisitError(supabase, user.diveCenterId, visitId);
  if (closedError) return { error: closedError };

  const { data, error } = await supabase.rpc("switch_visit_mode", {
    p_visit_id: visitId,
    p_to: to,
    p_remove_course_fees: removeCourseFees,
  });
  if (error) return { error: error.message };

  revalidatePath(`/diver-form/${diverId}`);
  return { removed: Number((data as { removed?: number } | null)?.removed ?? 0) };
}

// Applies a configured multi-dive Bundle (Settings > Courses > Bundles,
// migration 037) to an open fun-diving visit — migration 058. Nothing is
// deleted and no dive's site name is touched: each dive row's exact prices
// are saved to activity_bundle_snapshots and set to ₱0, and ONE new bundle
// row (row_type 'bundle') carries the bundle's price. The bundle must have
// the same dive count as the visit's dive rows. Nitrox/15L stay on the dive
// rows untouched. If the bundle doesn't include equipment, the diver's saved
// gear selection is priced with the same per-dive/per-day rule Apply Charges
// uses and put on the bundle row. The whole thing is one database function
// (apply_bundle), so it is all-or-nothing.
export async function applyBundleToVisit(
  diverId: string,
  visitId: string,
  bundleId: string,
): Promise<{ error?: string; updatedCount?: number }> {
  const user = await getCurrentUser();
  const supabase = await createClient();

  const closedError = await closedVisitError(supabase, user.diveCenterId, visitId);
  if (closedError) return { error: closedError };

  const { data: bundle } = await supabase
    .from("bundles")
    .select("id, equipment_included")
    .eq("id", bundleId)
    .eq("dive_center_id", user.diveCenterId)
    .maybeSingle();
  if (!bundle) return { error: "Bundle not found." };

  let equipmentRental = 0;
  if (!bundle.equipment_included) {
    const { data: rows } = await supabase
      .from("activities")
      .select("date")
      .eq("visit_id", visitId)
      .eq("dive_center_id", user.diveCenterId)
      .neq("status", "cancelled")
      .is("row_type", null);
    const totals = await resolveEquipmentCharge(user.diveCenterId, diverId);
    const seenDates = new Set<string>();
    for (const row of rows ?? []) {
      equipmentRental += totals.perDive;
      if (totals.perDay > 0 && !seenDates.has(row.date)) {
        equipmentRental += totals.perDay;
        seenDates.add(row.date);
      }
    }
  }

  const { data, error } = await supabase.rpc("apply_bundle", {
    p_visit_id: visitId,
    p_bundle_id: bundleId,
    p_equipment: equipmentRental,
  });
  if (error) return { error: error.message };

  revalidatePath(`/diver-form/${diverId}`);
  return { updatedCount: Number((data as { dives?: number } | null)?.dives ?? 0) };
}

// Takes a new-style bundle off an open bill: restores every dive's saved
// prices and deletes only the bundle row (migration 058). Bundles from
// before the rework have no saved prices and are refused.
export async function removeBundleFromVisit(
  diverId: string,
  visitId: string,
): Promise<{ error?: string }> {
  const user = await getCurrentUser();
  const supabase = await createClient();

  const closedError = await closedVisitError(supabase, user.diveCenterId, visitId);
  if (closedError) return { error: closedError };

  const { error } = await supabase.rpc("remove_bundle", { p_visit_id: visitId });
  if (error) return { error: error.message };

  revalidatePath(`/diver-form/${diverId}`);
  return {};
}

// Persists the secretary's picks for each ambiguous site-combo (a package,
// or a custom price) to visit_rate_selections, then re-runs Apply Charges —
// which will now resolve those same combos silently, matching
// diver-form.html's real resolvePackageGroupRates/saveRateSelection.
export async function saveRateSelectionsAndApply(
  diverId: string,
  visitId: string,
  selections: { siteKey: string; packageId: string | null; customPrice: number | null }[],
): Promise<{
  error?: string;
  updatedCount?: number;
  missingRateCount?: number;
  ambiguousGroups?: AmbiguousPackageGroup[];
}> {
  const user = await getCurrentUser();
  const supabase = await createClient();

  const closedError = await closedVisitError(supabase, user.diveCenterId, visitId);
  if (closedError) return { error: closedError };

  for (const sel of selections) {
    const { error } = await supabase.from("visit_rate_selections").upsert(
      {
        dive_center_id: user.diveCenterId,
        visit_id: visitId,
        site_key: sel.siteKey,
        package_id: sel.packageId,
        custom_price: sel.customPrice,
      },
      { onConflict: "visit_id,site_key" },
    );
    if (error) return { error: error.message };
  }

  return applyChargesToVisit(diverId, visitId);
}

// Fires when a row's Activity dropdown selection changes — matches
// diver-form.html's real onDiveSiteSelected/onCourseSelected: auto-fill
// whatever's resolvable immediately and save, same as the bulk Apply
// Charges pass but for one row picked by hand. Tier-mode site selection
// only fills fuel/shark (matching the live app's real autoFillFromDiveSite
// exactly — dive_rate there only ever comes from the bulk pass, which
// alone knows the row's true cumulative dive count).
export type ActivitySelectionPatch = {
  diveSite: string;
  diveRate?: number;
  fuelSurcharge?: number;
  marineTax?: number;
  sharkFee?: number;
  nitroxFee?: number;
  fifteenLFee?: number;
};

export async function autoFillFromActivitySelection(
  diverId: string,
  activityId: string,
  selection:
    | { kind: "course"; courseRateId: string; courseName: string }
    | { kind: "site"; siteName: string }
    | { kind: "package"; packageId: string; diveSiteCombo: string },
): Promise<{ error?: string; patch?: ActivitySelectionPatch }> {
  const user = await getCurrentUser();
  const supabase = await createClient();

  let update: {
    dive_site: string;
    dive_rate?: number;
    fuel_surcharge?: number;
    shark_fee?: number;
    marine_tax?: number;
    nitrox_fee?: number;
    fifteen_l_fee?: number;
    package_id?: string | null;
  };

  if (selection.kind === "course") {
    const result = await autoPriceCourseMode(user.diveCenterId, selection.courseRateId);
    // Same one-charge-per-visit rule as applyChargesToVisit's bulk pass —
    // this is the single-row path (a secretary manually re-picking a
    // course on one activity row), so it needs its own check: does any
    // OTHER non-cancelled row in this visit already carry a nonzero dive
    // rate? For a course-mode visit that can only mean the course was
    // already charged elsewhere.
    const { data: activityRow } = await supabase
      .from("activities")
      .select("visit_id, row_type")
      .eq("id", activityId)
      .maybeSingle();
    let diveRate = result.diveRate;
    // A course fee row (migration 060) always takes the full course rate: a
    // bill can hold any number of courses, so another row already carrying a
    // rate must never silently set this one to ₱0.
    if (activityRow?.visit_id && activityRow.row_type !== "course_fee") {
      const { count } = await supabase
        .from("activities")
        .select("id", { count: "exact", head: true })
        .eq("visit_id", activityRow.visit_id)
        .neq("id", activityId)
        .neq("status", "cancelled")
        .gt("dive_rate", 0);
      if ((count ?? 0) > 0) diveRate = 0;
    }
    update = {
      dive_site: selection.courseName,
      dive_rate: diveRate,
      fuel_surcharge: 0,
      marine_tax: 0,
      shark_fee: 0,
      nitrox_fee: 0,
      fifteen_l_fee: 0,
    };
  } else if (selection.kind === "package") {
    const result = await autoPricePackageMode(user.diveCenterId, selection.diveSiteCombo);
    update = {
      // dive_site stays the raw site combo (matching, Reports' per-site
      // counting) — the user picked one specific package by clicking it,
      // so package_id is known with certainty, no ambiguity to guess at.
      // See markBoatReturned's identical package_id/dive_site split.
      dive_site: selection.diveSiteCombo,
      package_id: selection.packageId,
      dive_rate: result.diveRate,
      fuel_surcharge: result.fuelSurcharge,
      marine_tax: result.marineTax,
      shark_fee: result.sharkFee,
    };
  } else {
    const site = await resolveSite(user.diveCenterId, selection.siteName);
    const { fuel, shark } = await otherChargesForSite(user.diveCenterId, site);
    update = { dive_site: selection.siteName, fuel_surcharge: fuel, shark_fee: shark };
  }

  const { error } = await supabase
    .from("activities")
    .update(update)
    .eq("id", activityId)
    .eq("dive_center_id", user.diveCenterId);
  if (error) return { error: error.message };

  revalidatePath(`/diver-form/${diverId}`);
  return {
    patch: {
      diveSite: update.dive_site,
      diveRate: update.dive_rate,
      fuelSurcharge: update.fuel_surcharge,
      marineTax: update.marine_tax,
      sharkFee: update.shark_fee,
      nitroxFee: update.nitrox_fee,
      fifteenLFee: update.fifteen_l_fee,
    },
  };
}

// Hard-delete, only when the visit has zero activities and zero payments —
// matches the live app's void-visit guard.
export async function voidVisit(diverId: string, visitId: string): Promise<{ error?: string }> {
  const user = await getCurrentUser();
  const supabase = await createClient();

  const [{ count: activityCount }, { count: paymentCount }, { count: addonCount }] = await Promise.all([
    supabase.from("activities").select("id", { count: "exact", head: true }).eq("visit_id", visitId),
    supabase.from("payments").select("id", { count: "exact", head: true }).eq("visit_id", visitId),
    // Add-ons (migration 059) would cascade-delete with the visit.
    supabase.from("visit_addons").select("id", { count: "exact", head: true }).eq("visit_id", visitId),
  ]);

  if ((activityCount ?? 0) > 0 || (paymentCount ?? 0) > 0 || (addonCount ?? 0) > 0) {
    return { error: "Can't void a visit that already has activities, add-ons or a payment on file." };
  }

  // Voiding hard-deletes the visit, which cascades to its deposits — a
  // cancelled deposit is part of the money trail (migration 047) and must
  // never disappear that way.
  const { count: cancelledDepositCount, error: depositCheckError } = await supabase
    .from("deposits")
    .select("id", { count: "exact", head: true })
    .eq("visit_id", visitId)
    .eq("status", "cancelled");
  if (depositCheckError) return { error: depositCheckError.message };
  if ((cancelledDepositCount ?? 0) > 0) {
    return { error: "Can't void this visit — it has a cancelled deposit on file, which must stay on record." };
  }

  const { error } = await supabase
    .from("visits")
    .delete()
    .eq("id", visitId)
    .eq("dive_center_id", user.diveCenterId);

  if (error) return { error: error.message };
  revalidatePath(`/diver-form/${diverId}`);
  return {};
}

// ── Server-side payment validation (shared by Save and Checkout) ────────
//
// Nothing money-related sent by the browser is trusted as-is: amounts and
// discount must be numbers, non-negative, at most 2 decimals and within
// what payments' numeric(12,2) columns hold; the exchange rate likewise
// (6 decimals, numeric(12,6)). The discount can't exceed the bill's
// subtotal (MK, 2026-10-03: no other discount rule or role limit). Any
// typed exchange rate is accepted (MK's call) but one that differs from
// the stored rate is recorded via log_payment_event (migration 052).

const MAX_MONEY = 9_999_999_999.99;
const MAX_RATE = 999_999.999999;

function hasAtMostDecimals(value: number, places: number): boolean {
  const f = 10 ** places;
  return Math.abs(value * f - Math.round(value * f)) < 1e-6;
}

function paymentInputError(input: PaymentInput, subtotal: number): string | null {
  const money: [string, unknown][] = [
    ["Cash", input.cashAmount],
    ["Card", input.cardAmount],
    ["Online", input.onlineAmount],
    ["Foreign cash amount", input.cashAmountForeign],
    ["Discount", input.discount],
  ];
  for (const [label, value] of money) {
    if (typeof value !== "number" || !Number.isFinite(value)) return `${label} must be a number.`;
    if (value < 0) return `${label} can't be negative.`;
    if (!hasAtMostDecimals(value, 2)) return `${label} can have at most 2 decimal places.`;
    if (value > MAX_MONEY) return `${label} is too large.`;
  }
  const rate = input.cashExchangeRate;
  if (typeof rate !== "number" || !Number.isFinite(rate)) return "Exchange rate must be a number.";
  if (rate < 0) return "Exchange rate can't be negative.";
  if (!hasAtMostDecimals(rate, 6)) return "Exchange rate can have at most 6 decimal places.";
  if (rate > MAX_RATE) return "Exchange rate is too large.";
  if (Math.round(input.discount * 100) > Math.round(subtotal * 100)) {
    return `Discount can't be more than the bill's subtotal (₱${subtotal.toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}).`;
  }
  return null;
}

async function logPaymentEvent(
  supabase: Awaited<ReturnType<typeof createClient>>,
  visitId: string,
  action: "payment_rejected" | "payment_rate_override",
  notes: string,
): Promise<string | null> {
  const { error } = await supabase.rpc("log_payment_event", { p_visit_id: visitId, p_action: action, p_notes: notes });
  return error ? error.message : null;
}

// Records a foreign-cash rate that differs from the dive center's stored
// rate for that currency — only when it's newly entered (not on every
// re-save of an already-recorded rate). Returns an error message if the
// audit entry could not be written, so the payment isn't saved unrecorded.
async function recordRateOverride(
  supabase: Awaited<ReturnType<typeof createClient>>,
  visitId: string,
  input: PaymentInput,
  storedCurrencies: { code: string; rateToPhp: number }[],
): Promise<string | null> {
  if (!(input.cashAmountForeign > 0) || !input.cashCurrencyCode) return null;
  const stored = storedCurrencies.find((c) => c.code === input.cashCurrencyCode);
  if (stored && Math.abs(stored.rateToPhp - input.cashExchangeRate) < 1e-9) return null;
  const { data: previous } = await supabase
    .from("payments")
    .select("cash_currency_code, cash_exchange_rate")
    .eq("visit_id", visitId)
    .maybeSingle();
  if (
    previous &&
    previous.cash_currency_code === input.cashCurrencyCode &&
    Math.abs(Number(previous.cash_exchange_rate) - input.cashExchangeRate) < 1e-9
  ) {
    return null;
  }
  return logPaymentEvent(
    supabase,
    visitId,
    "payment_rate_override",
    `${input.cashCurrencyCode} rate ${input.cashExchangeRate} entered (stored rate: ${stored ? stored.rateToPhp : "none"}) for ${input.cashAmountForeign} ${input.cashCurrencyCode}.`,
  );
}

// ── Bill summary / payment (kept open — not checkout) ───────────────────

export async function savePaymentOnly(
  diverId: string,
  visitId: string,
  expectedUpdatedAt: string,
  // The total the page was showing — only compared against the server's own
  // total (stale-page check), never stored or used for the balance.
  displayedGrandTotalPhp: number,
  input: PaymentInput,
): Promise<{ error?: string; conflict?: boolean; updatedAt?: string }> {
  const user = await getCurrentUser();
  const supabase = await createClient();

  // This action only ever writes to `payments`, not `visits` — so unlike
  // checkoutVisit (which already has a real visits.update to piggyback the
  // check on), the optimistic-concurrency gate needs its own self-
  // reassignment touch: no visits column actually changes, this exists
  // purely to atomically enforce the version check and bump
  // visits.updated_at (visits_set_updated_at trigger, migration 033) as the
  // shared token both this action and checkoutVisit contend on.
  const { data: visitRow } = await supabase
    .from("visits")
    .select("is_active")
    .eq("id", visitId)
    .eq("dive_center_id", user.diveCenterId)
    .single();
  if (!visitRow) return { error: "Visit not found." };

  // Grand total from the visit's stored activities — exactly what the Bill
  // Summary shows (sum of non-cancelled activities.total, which the
  // compute_activity_total trigger maintains). Never the browser's figure.
  const { data: activityRows, error: activitiesError } = await supabase
    .from("activities")
    .select("total, status")
    .eq("visit_id", visitId)
    .eq("dive_center_id", user.diveCenterId);
  if (activitiesError) return { error: activitiesError.message };
  // + this visit's add-ons (migration 059), from the one shared function.
  const addonTotalPhp = (await loadAddonTotals(supabase, [visitId])).get(visitId) ?? 0;
  const grandTotalPhp =
    Math.round(
      ((activityRows ?? [])
        .filter((a) => a.status !== "cancelled")
        .reduce((s, a) => s + Number(a.total), 0) +
        addonTotalPhp) *
        100,
    ) / 100;

  const inputProblem = paymentInputError(input, grandTotalPhp);
  if (inputProblem) {
    await logPaymentEvent(supabase, visitId, "payment_rejected", `Save refused: ${inputProblem}`);
    return { error: inputProblem };
  }
  if (
    typeof displayedGrandTotalPhp !== "number" ||
    Math.round(displayedGrandTotalPhp * 100) !== Math.round(grandTotalPhp * 100)
  ) {
    await logPaymentEvent(
      supabase,
      visitId,
      "payment_rejected",
      `Save refused: page showed a total of ${displayedGrandTotalPhp}, server total is ${grandTotalPhp.toFixed(2)}.`,
    );
    return {
      error: "This bill's totals changed since the page was loaded — reload the page before saving.",
      conflict: true,
    };
  }

  if (input.onlineAmount > 0 && !input.onlineChannel) {
    // Grandfathers pre-existing online amounts recorded before this field
    // existed — an old online payment stays valid with a blank channel
    // forever unless someone actually changes the online amount, at which
    // point a channel becomes required same as any new online entry.
    const { data: existingForChannelCheck } = await supabase
      .from("payments")
      .select("online_amount")
      .eq("visit_id", visitId)
      .maybeSingle();
    const unchanged = existingForChannelCheck && Number(existingForChannelCheck.online_amount) === input.onlineAmount;
    if (!unchanged) {
      return { error: "Select an Online channel before saving." };
    }
  }

  const { data: touched, error: touchError } = await supabase
    .from("visits")
    .update({ is_active: visitRow.is_active })
    .eq("id", visitId)
    .eq("dive_center_id", user.diveCenterId)
    .eq("updated_at", expectedUpdatedAt)
    .select("updated_at")
    .maybeSingle();
  if (touchError) return { error: touchError.message };
  if (!touched) {
    return {
      error: "Someone else already changed this bill — reload the page to see their version before saving.",
      conflict: true,
    };
  }

  // Deposits total is computed here from the visit's active deposits —
  // never taken from the browser (same query as checkoutVisit).
  const { data: depositRows, error: depositsError } = await supabase
    .from("deposits")
    .select("amount")
    .eq("visit_id", visitId)
    .eq("status", "active");
  if (depositsError) return { error: depositsError.message };
  const depositsTotal = (depositRows ?? []).reduce((s, d) => s + Number(d.amount), 0);

  const config = await loadPaymentConfig(user.diveCenterId);
  const amountOwed = grandTotalPhp - input.discount - depositsTotal;
  const breakdown = computePaymentBreakdown(input, config.cardSurchargeRate, config.onlineSurchargeRate, amountOwed);
  const balance = Math.max(0, amountOwed - breakdown.totalCollected);

  const rateLogError = await recordRateOverride(supabase, visitId, input, config.currencies);
  if (rateLogError) return { error: `Could not record the exchange rate in the audit log: ${rateLogError}` };

  let finalOnlineChannel: PaymentChannel | null = null;
  let finalCustomOnlineChannelId: string | null = null;
  if (breakdown.onlineAmount > 0 && input.onlineChannel) {
    if (input.onlineChannel === "custom") {
      const resolved = await resolveOnlineChannel(supabase, user.diveCenterId, {
        channelId: input.customOnlineChannelId,
        newChannelLabel: input.newOnlineChannelLabel,
      });
      if ("error" in resolved) return { error: resolved.error };
      finalOnlineChannel = resolved.channel;
      finalCustomOnlineChannelId = resolved.customChannelId;
    } else {
      finalOnlineChannel = input.onlineChannel as PaymentChannel;
    }
  }

  const { error } = await supabase.from("payments").upsert(
    {
      dive_center_id: user.diveCenterId,
      diver_id: diverId,
      visit_id: visitId,
      cash_amount: breakdown.cashAmount,
      cash_amount_foreign: breakdown.cashAmountForeign || null,
      cash_currency_code: breakdown.cashCurrencyCode,
      cash_exchange_rate: breakdown.cashExchangeRate || null,
      card_amount: breakdown.cardAmount,
      online_amount: breakdown.onlineAmount,
      online_channel: finalOnlineChannel,
      custom_online_channel_id: finalCustomOnlineChannelId,
      total_paid: breakdown.totalCollected,
      balance,
      discount: input.discount,
      grand_total_php: grandTotalPhp,
      card_surcharge_rate: breakdown.cardSurchargeRate,
      online_surcharge_rate: breakdown.onlineSurchargeRate,
      card_surcharge_amount: breakdown.cardSurchargeAmount,
      online_surcharge_amount: breakdown.onlineSurchargeAmount,
      total_surcharge: breakdown.totalSurcharge,
      total_collected: breakdown.totalCollected,
      excess_amount: Math.round(breakdown.excessAmount * 100) / 100,
      notes: input.notes.trim() || null,
      is_paid: false,
    },
    { onConflict: "visit_id" },
  );

  if (error) return { error: error.message };
  revalidatePath(`/diver-form/${diverId}`);
  return { updatedAt: touched.updated_at };
}

export async function addDeposit(
  diverId: string,
  visitId: string,
  amount: number,
  method: "cash" | "card" | "online",
  // "custom" (an existing per-dive-center channel, identified by
  // channelId) or the ADD_CHANNEL_VALUE sentinel resolved to "custom" by
  // the client, or a base PaymentChannel key directly.
  channel: string | null,
  channelId: string | null,
  newChannelLabel: string | null,
  receivedBy: string,
): Promise<{ error?: string; id?: string }> {
  if (!(amount > 0)) return { error: "Deposit amount must be greater than 0." };
  if (method === "online" && !channel) return { error: "Select an Online channel." };

  const user = await getCurrentUser();
  const supabase = await createClient();

  let finalChannel: PaymentChannel | null = null;
  let finalCustomChannelId: string | null = null;
  if (method === "online" && channel) {
    if (channel === "custom") {
      const resolved = await resolveOnlineChannel(supabase, user.diveCenterId, { channelId, newChannelLabel });
      if ("error" in resolved) return { error: resolved.error };
      finalChannel = resolved.channel;
      finalCustomChannelId = resolved.customChannelId;
    } else {
      finalChannel = channel as PaymentChannel;
    }
  }

  // Returns the real row id — the panel previously keyed a just-added
  // deposit by a client-generated UUID, which Cancel Deposit can't act on.
  const { data: inserted, error } = await supabase
    .from("deposits")
    .insert({
      dive_center_id: user.diveCenterId,
      diver_id: diverId,
      visit_id: visitId,
      amount,
      method,
      channel: finalChannel,
      custom_channel_id: finalCustomChannelId,
      deposit_date: manilaTodayStr(),
      received_by: receivedBy.trim() || null,
      recorded_by_user_id: user.id,
    })
    .select("id")
    .single();

  if (error) return { error: error.message };
  revalidatePath(`/diver-form/${diverId}`);
  return { id: inserted.id };
}

// Soft-cancels a deposit via the cancel_deposit RPC (migration 047), which
// does everything that matters server-side in one transaction: billing
// password check (same hash as verify_billing_unlock) with wrong-attempt
// rate limiting, tenant check, row lock against double-clicks, refund cap,
// forfeited = amount − refund computed there (never taken from the client),
// and the audit_logs entry. Only the requested refund value comes from here.
export type CancelDepositInput = {
  refundAmount: string;
  reason: string;
  password: string;
  refundMethod: "cash" | "card" | "online" | null;
  // A base PaymentChannel key, or "custom" with refundCustomChannelId.
  refundChannel: string | null;
  refundCustomChannelId: string | null;
};

export async function cancelDeposit(
  diverId: string,
  visitId: string,
  depositId: string,
  input: CancelDepositInput,
): Promise<{ error?: string; deposits?: Deposit[]; visitUpdatedAt?: string | null }> {
  const refund = input.refundAmount.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(refund)) {
    return { error: "Refund amount must be 0 or more, with at most 2 decimal places." };
  }
  if (!input.reason.trim()) return { error: "A cancellation reason is required." };
  if (!input.password) return { error: "Enter the billing password." };

  await getCurrentUser();
  const supabase = await createClient();

  const isRefund = Number(refund) > 0;
  const { data, error } = await supabase.rpc("cancel_deposit", {
    p_deposit_id: depositId,
    p_refund_amount: refund,
    p_reason: input.reason,
    p_password: input.password,
    p_refund_method: isRefund ? input.refundMethod : null,
    p_refund_channel: isRefund && input.refundMethod === "online" ? input.refundChannel : null,
    p_refund_custom_channel_id:
      isRefund && input.refundMethod === "online" && input.refundChannel === "custom" ? input.refundCustomChannelId : null,
  });
  if (error) return { error: error.message };
  const result = data as { ok: boolean; error?: string; visit_updated_at?: string | null };
  if (!result?.ok) return { error: result?.error ?? "Could not cancel this deposit." };

  revalidatePath(`/diver-form/${diverId}`);
  revalidatePath("/reports");
  return { deposits: await loadDeposits(visitId), visitUpdatedAt: result.visit_updated_at ?? null };
}

// ── Checkout ─────────────────────────────────────────────────────────────
//
// Closes the bill for real: totals, payment record, invoice snapshot (what
// Billing Audit's Reports tab already reads). No email is sent here — that
// stays a separate, explicit, user-clicked action (sendInvoice below),
// matching this app's established anti-auto-trigger convention (no
// auto-print/auto-send anywhere else either).

export async function checkoutVisit(
  diverId: string,
  visitId: string,
  expectedUpdatedAt: string,
  input: PaymentInput,
): Promise<{ error?: string; invoiceId?: string; conflict?: boolean }> {
  const user = await getCurrentUser();
  const supabase = await createClient();

  const [{ data: diver }, { data: activitiesRaw }, { data: depositsRaw }] = await Promise.all([
    supabase.from("divers").select("first_name, last_name, nationality").eq("id", diverId).single(),
    supabase
      .from("activities")
      .select(
        "date, dive_site, package_id, staff_name, dive_rate, fuel_surcharge, marine_tax, shark_fee, nitrox_fee, fifteen_l_fee, equipment_rental, addons, status, row_type",
      )
      .eq("visit_id", visitId),
    // Cancelled deposits (migration 047) are no longer credited to the bill.
    supabase.from("deposits").select("amount").eq("visit_id", visitId).eq("status", "active"),
  ]);

  if (!diver) return { error: "Diver not found." };

  // A bundle row (migration 058) always goes last on the invoice; every other
  // row keeps the order it had (Array.sort is stable).
  const activities = [...(activitiesRaw ?? [])].sort(
    (a, b) => Number(a.row_type === "bundle") - Number(b.row_type === "bundle"),
  );
  const stillOpen = activities.some((a) => a.status === "planned" || a.status === "scheduled" || a.status === "ongoing");
  if (stillOpen) {
    return { error: "Every activity must be completed or cancelled before checkout." };
  }
  if (activities.length === 0) {
    return { error: "Add at least one activity before checking out." };
  }

  const completed = activities.filter((a) => a.status !== "cancelled");
  // Add-ons (migration 059): the visit's own list for the invoice, and its
  // total from the same shared function every other screen uses.
  const { data: addonRows } = await supabase
    .from("visit_addons")
    .select("description, category_name, amount")
    .eq("visit_id", visitId)
    .order("created_at", { ascending: true });
  const addonTotal = (await loadAddonTotals(supabase, [visitId])).get(visitId) ?? 0;
  const grandTotal =
    Math.round(
      (completed.reduce((s, a) => s + (Number(a.dive_rate) + Number(a.fuel_surcharge) + Number(a.marine_tax) + Number(a.shark_fee) + Number(a.nitrox_fee) + Number(a.fifteen_l_fee) + Number(a.equipment_rental) + Number(a.addons)), 0) +
        addonTotal) *
        100,
    ) / 100;
  const depositsTotal = (depositsRaw ?? []).reduce((s, d) => s + Number(d.amount), 0);

  // Same server-side validation as savePaymentOnly (grand total above is
  // already computed here from the stored activities).
  const inputProblem = paymentInputError(input, grandTotal);
  if (inputProblem) {
    await logPaymentEvent(supabase, visitId, "payment_rejected", `Checkout refused: ${inputProblem}`);
    return { error: inputProblem };
  }

  if (input.onlineAmount > 0 && !input.onlineChannel) {
    // Same grandfathering as savePaymentOnly — an unchanged pre-existing
    // online amount doesn't need a channel; only a new/changed one does.
    const { data: existingForChannelCheck } = await supabase
      .from("payments")
      .select("online_amount")
      .eq("visit_id", visitId)
      .maybeSingle();
    const unchanged = existingForChannelCheck && Number(existingForChannelCheck.online_amount) === input.onlineAmount;
    if (!unchanged) {
      return { error: "Select an Online channel before checking out." };
    }
  }

  const config = await loadPaymentConfig(user.diveCenterId);
  const amountOwed = grandTotal - input.discount - depositsTotal;
  const breakdown = computePaymentBreakdown(input, config.cardSurchargeRate, config.onlineSurchargeRate, amountOwed);
  const balance = amountOwed - breakdown.totalCollected;

  if (balance > 0.01) {
    return { error: `Balance of ₱${Math.round(balance).toLocaleString()} still due — collect full payment before checkout.` };
  }

  const rateLogError = await recordRateOverride(supabase, visitId, input, config.currencies);
  if (rateLogError) return { error: `Could not record the exchange rate in the audit log: ${rateLogError}` };

  // Optimistic-concurrency check: this WHERE clause only matches if nobody
  // else has changed the visit since expectedUpdatedAt was loaded (the
  // visits_set_updated_at trigger, migration 033, bumps updated_at on every
  // write) — protects against two sessions both clicking Checkout on the
  // same bill near-simultaneously, which would otherwise silently overwrite
  // one payment breakdown with the other's and create two invoice snapshots.
  const { data: visitClosed, error: visitError } = await supabase
    .from("visits")
    .update({
      is_paid: true,
      is_active: false,
      visit_end: manilaTodayStr(),
      visit_status: "closed",
    })
    .eq("id", visitId)
    .eq("dive_center_id", user.diveCenterId)
    .eq("updated_at", expectedUpdatedAt)
    .select("id")
    .maybeSingle();
  if (visitError) return { error: visitError.message };
  if (!visitClosed) {
    return {
      error: "Someone else already changed this bill — reload the page to see their version before checking out.",
      conflict: true,
    };
  }

  let finalOnlineChannel: PaymentChannel | null = null;
  let finalCustomOnlineChannelId: string | null = null;
  if (breakdown.onlineAmount > 0 && input.onlineChannel) {
    if (input.onlineChannel === "custom") {
      const resolved = await resolveOnlineChannel(supabase, user.diveCenterId, {
        channelId: input.customOnlineChannelId,
        newChannelLabel: input.newOnlineChannelLabel,
      });
      if ("error" in resolved) return { error: resolved.error };
      finalOnlineChannel = resolved.channel;
      finalCustomOnlineChannelId = resolved.customChannelId;
    } else {
      finalOnlineChannel = input.onlineChannel as PaymentChannel;
    }
  }

  const { error: paymentError } = await supabase.from("payments").upsert(
    {
      dive_center_id: user.diveCenterId,
      diver_id: diverId,
      visit_id: visitId,
      cash_amount: breakdown.cashAmount,
      cash_amount_foreign: breakdown.cashAmountForeign || null,
      cash_currency_code: breakdown.cashCurrencyCode,
      cash_exchange_rate: breakdown.cashExchangeRate || null,
      card_amount: breakdown.cardAmount,
      online_amount: breakdown.onlineAmount,
      online_channel: finalOnlineChannel,
      custom_online_channel_id: finalCustomOnlineChannelId,
      total_paid: breakdown.totalCollected,
      balance: Math.max(0, balance),
      discount: input.discount,
      grand_total_php: grandTotal,
      card_surcharge_rate: breakdown.cardSurchargeRate,
      online_surcharge_rate: breakdown.onlineSurchargeRate,
      card_surcharge_amount: breakdown.cardSurchargeAmount,
      online_surcharge_amount: breakdown.onlineSurchargeAmount,
      total_surcharge: breakdown.totalSurcharge,
      total_collected: breakdown.totalCollected,
      excess_amount: Math.round(breakdown.excessAmount * 100) / 100,
      notes: input.notes.trim() || null,
      is_paid: true,
      paid_at: new Date().toISOString(),
    },
    { onConflict: "visit_id" },
  );
  if (paymentError) return { error: paymentError.message };

  // Resolve any resolved package_ids to their friendly package_name for the
  // invoice's own dive_site display — the invoice reads this as plain text
  // (InvoicePanel.tsx), unlike Reports Overview's per-site activity bars or
  // Apply Charges' site-combo matching, both of which need the row's real
  // dive_site (the raw joined site combo) left untouched. Falls back to the
  // raw combo for any row with no resolved package_id (tier mode, or a
  // package-mode row never run through Apply Charges/Boat Return's match).
  const packageIds = [...new Set(completed.map((a) => a.package_id).filter((id): id is string => !!id))];
  const { data: packageRows } = packageIds.length
    ? await supabase.from("packages").select("id, package_name").in("id", packageIds)
    : { data: [] };
  const packageNameById = new Map((packageRows ?? []).map((p) => [p.id, p.package_name]));

  const diverName = `${diver.first_name} ${diver.last_name}`;
  const snapshot = {
    diver_name: diverName,
    nationality: diver.nationality,
    activities: completed.map((a) => ({
      date: a.date,
      dive_site: (a.package_id && packageNameById.get(a.package_id)) || a.dive_site,
      staff_name: a.staff_name,
      dive_rate: Number(a.dive_rate),
      fuel_surcharge: Number(a.fuel_surcharge),
      marine_tax: Number(a.marine_tax),
      shark_fee: Number(a.shark_fee),
      nitrox_fee: Number(a.nitrox_fee),
      fifteen_l_fee: Number(a.fifteen_l_fee),
      equipment_rental: Number(a.equipment_rental),
      addons: Number(a.addons),
      status: a.status,
    })),
    // Visit-level add-ons (migration 059). Older invoices have no such key and
    // keep showing their per-row Add-ons column.
    addons_list: (addonRows ?? []).map((r) => ({
      description: r.description,
      category: r.category_name,
      amount: Number(r.amount),
    })),
    discount: input.discount,
    payment: {
      cash_amount: breakdown.cashAmount,
      cash_amount_foreign: breakdown.cashAmountForeign,
      cash_currency: breakdown.cashCurrencyCode,
      cash_exchange_rate: breakdown.cashExchangeRate,
      card_amount: breakdown.cardAmount,
      online_amount: breakdown.onlineAmount,
      online_channel: finalOnlineChannel,
      card_surcharge_rate: breakdown.cardSurchargeRate,
      online_surcharge_rate: breakdown.onlineSurchargeRate,
      card_surcharge_amount: breakdown.cardSurchargeAmount,
      online_surcharge_amount: breakdown.onlineSurchargeAmount,
      total_surcharge: breakdown.totalSurcharge,
      total_collected: breakdown.totalCollected,
      excess_amount: Math.round(breakdown.excessAmount * 100) / 100,
    },
    grand_total: grandTotal,
    total_collected: breakdown.totalCollected,
    closed_at: new Date().toISOString(),
    closed_by: user.fullName,
  };

  const { data: invoice, error: invoiceError } = await supabase
    .from("invoice_emails")
    .insert({
      dive_center_id: user.diveCenterId,
      diver_id: diverId,
      visit_id: visitId,
      invoice_snapshot: snapshot,
      sent_by: user.id,
    })
    .select("id")
    .single();
  if (invoiceError) return { error: invoiceError.message };

  const { data: currentVisit } = await supabase.from("visits").select("invoice_count").eq("id", visitId).single();
  await supabase
    .from("visits")
    .update({ invoice_count: (currentVisit?.invoice_count ?? 0) + 1 })
    .eq("id", visitId);

  revalidatePath(`/diver-form/${diverId}`);
  revalidatePath("/reports");
  return { invoiceId: invoice.id };
}

// Explicit, separate, user-clicked action — checkout never sends an email
// itself. Sends via Resend (a test/isolated Resend account for now, not the
// live app's connected one — see RESEND_API_KEY in .env.local), and only
// marks the invoice as sent once the email actually goes out successfully.
export async function sendInvoice(diverId: string, invoiceEmailId: string): Promise<{ error?: string }> {
  const user = await getCurrentUser();
  const supabase = await createClient();

  const [{ data: invoice }, { data: diver }, { data: dc }] = await Promise.all([
    supabase
      .from("invoice_emails")
      .select("invoice_snapshot, visit_id")
      .eq("id", invoiceEmailId)
      .eq("dive_center_id", user.diveCenterId)
      .single(),
    supabase.from("divers").select("email, first_name, last_name").eq("id", diverId).single(),
    supabase.from("dive_centers").select("name").eq("id", user.diveCenterId).single(),
  ]);

  if (!invoice) return { error: "Invoice not found." };
  if (!diver?.email) return { error: "This diver has no email address on file." };

  // The snapshot has no deposits; show the visit's active ones (same as the
  // print view and Bill Summary's Deposits Applied).
  const { data: depositRows, error: depositsError } = await supabase
    .from("deposits")
    .select("amount")
    .eq("visit_id", invoice.visit_id)
    .eq("status", "active");
  if (depositsError) return { error: `Could not load deposits: ${depositsError.message}` };

  const html = buildInvoiceEmailHtml({
    diveCenterName: dc?.name ?? "Your Dive Center",
    snapshot: (invoice.invoice_snapshot ?? {}) as Record<string, unknown>,
    depositsApplied: (depositRows ?? []).reduce((s, d) => s + Number(d.amount), 0),
  });

  const resend = getResendClient();
  const { error: sendError } = await resend.emails.send({
    from: RESEND_FROM_EMAIL,
    to: diver.email,
    subject: `Your invoice from ${dc?.name ?? "Your Dive Center"}`,
    html,
  });

  if (sendError) {
    await supabase
      .from("invoice_emails")
      .update({ email_delivery_status: "failed" })
      .eq("id", invoiceEmailId)
      .eq("dive_center_id", user.diveCenterId);
    revalidatePath(`/diver-form/${diverId}`);
    return { error: `Could not send invoice email: ${sendError.message}` };
  }

  const { error } = await supabase
    .from("invoice_emails")
    .update({
      email_sent_at: new Date().toISOString(),
      email_sent_by: user.id,
      email_delivery_status: "sent",
    })
    .eq("id", invoiceEmailId)
    .eq("dive_center_id", user.diveCenterId);

  if (error) return { error: error.message };
  revalidatePath(`/diver-form/${diverId}`);
  return {};
}

// Used right after checkout — visitId isn't known to be closed until the
// insert commits, so re-fetch by the invoice's own visit rather than
// threading extra return values through checkoutVisit.
export async function getInvoiceForVisit(invoiceId: string) {
  await getCurrentUser();
  const supabase = await createClient();
  const { data } = await supabase.from("invoice_emails").select("visit_id").eq("id", invoiceId).maybeSingle();
  if (!data) return null;
  return loadInvoiceForVisit(data.visit_id);
}

// ── Bill unlock ──────────────────────────────────────────────────────────
//
// Goes through the unlock_bill RPC (migration 048): the billing password is
// checked server-side with the same wrong-attempt lockout as Cancel Deposit
// (5 tries / 30 minutes, one shared counter per user), and the visit reopen
// + 'bill_unlocked' audit_logs row (what Billing Audit's Bill Unlock Log
// reads) happen in the same transaction.
export async function unlockBill(
  diverId: string,
  visitId: string,
  passwordAttempt: string,
): Promise<{ error?: string }> {
  const user = await getCurrentUser();
  const supabase = await createClient();

  const { data: diver } = await supabase.from("divers").select("first_name, last_name").eq("id", diverId).maybeSingle();
  const diverName = diver ? `${diver.first_name} ${diver.last_name}` : "Diver";

  const { data, error } = await supabase.rpc("unlock_bill", {
    p_visit_id: visitId,
    p_password: passwordAttempt,
    p_notes: `${diverName} — bill reopened for edits by ${user.fullName}`,
  });
  if (error) return { error: error.message };
  const result = data as { ok: boolean; error?: string };
  if (!result?.ok) return { error: result?.error ?? "Could not unlock this bill." };

  revalidatePath(`/diver-form/${diverId}`);
  revalidatePath("/reports");
  return {};
}
