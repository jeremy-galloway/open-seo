// Fork: text patterns shared by the listing scan (matching Google snippets)
// and the website reader (reading the business's own site).

/** US numbers to ten digits: a leading country code 1 is dropped. */
export function phoneDigits(text: string) {
  const digits = text.replace(/\D/g, "");
  return digits.length === 11 && digits.startsWith("1")
    ? digits.slice(1)
    : digits;
}

export const PHONE_PATTERN =
  /(?:\+?1[\s.-]*)?(?:\(\d{3}\)|\b\d{3})[\s.-]*\d{3}[\s.-]*\d{4}\b/g;
export const ZIP_PATTERN = /\b\d{5}(?:-\d{4})?\b/g;
const STREET_SUFFIX =
  "street|st|avenue|ave|road|rd|drive|dr|lane|ln|boulevard|blvd|court|ct|way|place|pl|parkway|pkwy|circle|cir|highway|hwy|trail|trl|park|plaza|square|sq|loop|crossing|xing|pike|terrace|ter";
export const STREET_PATTERN = new RegExp(
  `\\b\\d{1,6}\\s+(?:[\\p{L}\\d.'-]+\\s+){0,4}?(?:${STREET_SUFFIX})\\b(?:\\.?\\s+(?:north|south|east|west|[nsew]\\b\\.?))?`,
  "giu",
);

/**
 * Text with its phone numbers blanked out. A phone number's last digits sit
 * right before an address in many snippets ("...332-5423 office. 100 CHASE
 * PARK S."), and the street pattern would otherwise swallow them: the address
 * then looks wrong although it is right.
 */
export const withoutPhones = (text: string) => text.replace(PHONE_PATTERN, " ");

/** Street addresses found in text, ignoring anything inside phone numbers. */
export const streetsIn = (text: string) =>
  withoutPhones(text).match(STREET_PATTERN) ?? [];

const STREET_WORDS: Record<string, string> = {
  street: "st",
  avenue: "ave",
  road: "rd",
  drive: "dr",
  lane: "ln",
  boulevard: "blvd",
  court: "ct",
  place: "pl",
  parkway: "pkwy",
  circle: "cir",
  highway: "hwy",
  trail: "trl",
  north: "n",
  south: "s",
  east: "e",
  west: "w",
};

/** "123 North Main Street" and "123 N. Main St" give the same key. */
export function streetKey(street: string) {
  return street
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => STREET_WORDS[word] ?? word)
    .join("");
}

/** The street without its suite or unit ("#128", "Suite 2", ", Ste 2"). */
export const streetWithoutUnit = (street: string) =>
  street.split(/,|#|\b(?:suite|ste|unit|apt)\b/i)[0];
