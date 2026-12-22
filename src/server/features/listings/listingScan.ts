/* eslint-disable max-lines -- fork (ypsum): the listing scan is one cohesive module */
// Directory listing check, ported from ypsum/open-seo and switched to US data. For one business (name, address,
// phone, website) it finds the business's entries on the portals of
// LISTING_PORTALS through Google results and classifies each portal as
// correct, deviating (which fields), duplicate, found but not verifiable, or
// not found. Results live in R2 (no migration that would collide with
// upstream's numbered migrations on every sync).
import { env } from "cloudflare:workers";
import { z } from "zod";
import type { BillingCustomerContext } from "@/server/billing/subscription";
import { createDataforseoClient } from "@/server/lib/dataforseo";
import { dataforseoPricing } from "@/server/lib/dataforseo/pricing";
import type { ListingSerpItem as SerpLiveItem } from "@/server/lib/dataforseo/listingSerp";
import { AppError } from "@/server/lib/errors";
import {
  portalsForGroups,
  type ListingPortal,
  type ListingPortalGroup,
} from "@/server/features/listings/portals";

const PREFIX = "listings/";
const DEFAULT_LOCATION_CODE = 2840; // United States
const DEFAULT_LANGUAGE_CODE = "en";
// Google rarely has ten pages for a small business; deeper searches came back
// as partial results.
const BROAD_DEPTH = 50;
const PHONE_DEPTH = 30;
const SITE_DEPTH = 20;
/** Portals per `site:` search; keeps the query well under Google's 32 words. */
const SITES_PER_QUERY = 6;

export const napSchema = z.object({
  name: z.string().trim().min(2).max(200),
  street: z.string().trim().min(2).max(200),
  postalCode: z
    .string()
    .trim()
    .regex(/^\d{5}(-\d{4})?$/)
    .describe("US ZIP code, 5 digits or ZIP+4."),
  city: z.string().trim().min(2).max(100),
  phone: z.string().trim().min(5).max(40),
  website: z.string().trim().max(300).optional(),
});

type Nap = z.infer<typeof napSchema>;

type Field = "phone" | "postalCode" | "street";
type Status =
  | "correct"
  | "deviating"
  | "duplicate"
  | "unverified"
  | "not_found";

type Entry = {
  url: string;
  title: string;
  snippet: string;
  mismatches: Field[];
};

const compact = (text: string) =>
  text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/** US numbers to ten digits: a leading country code 1 is dropped. */
function phoneDigits(text: string) {
  const digits = text.replace(/\D/g, "");
  return digits.length === 11 && digits.startsWith("1")
    ? digits.slice(1)
    : digits;
}

const PHONE_PATTERN =
  /(?:\+?1[\s.-]*)?(?:\(\d{3}\)|\b\d{3})[\s.-]*\d{3}[\s.-]*\d{4}\b/g;
const ZIP_PATTERN = /\b\d{5}(?:-\d{4})?\b/g;
const STREET_SUFFIX =
  "street|st|avenue|ave|road|rd|drive|dr|lane|ln|boulevard|blvd|court|ct|way|place|pl|parkway|pkwy|circle|cir|highway|hwy|trail|trl|park|plaza|square|sq|loop|crossing|xing|pike|terrace|ter";
const STREET_PATTERN = new RegExp(
  `\\b\\d{1,6}\\s+(?:[\\p{L}\\d.'-]+\\s+){0,4}?(?:${STREET_SUFFIX})\\b(?:\\.?\\s+(?:north|south|east|west|[nsew]\\b\\.?))?`,
  "giu",
);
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
function streetKey(street: string) {
  return street
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => STREET_WORDS[word] ?? word)
    .join("");
}

function hostOf(url: string) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** Whether the URL is on the portal's host or subdomain, and under its path. */
function belongsTo(url: string, portal: ListingPortal) {
  let host: string;
  let path: string;
  try {
    const parsed = new URL(url);
    host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    path = parsed.pathname.toLowerCase();
  } catch {
    return false;
  }
  return portal.domains.some((entry) => {
    const [domain, ...segments] = entry.split("/");
    const prefix = segments.length > 0 ? `/${segments.join("/")}` : "";
    return (
      (host === domain || host.endsWith(`.${domain}`)) &&
      (prefix === "" || path === prefix || path.startsWith(`${prefix}/`))
    );
  });
}

function normalizeUrl(url: string) {
  try {
    const parsed = new URL(url);
    return `${parsed.hostname.replace(/^www\./, "")}${parsed.pathname.replace(/\/$/, "")}`.toLowerCase();
  } catch {
    return url;
  }
}

/** The fields an entry's title and snippet contradict, if it shows them. */
function compareToNap(text: string, nap: Nap) {
  const mismatches: Field[] = [];
  let checked = 0;
  const phones = (text.match(PHONE_PATTERN) ?? []).map(phoneDigits);
  if (phones.length > 0) {
    checked++;
    if (!phones.includes(phoneDigits(nap.phone))) mismatches.push("phone");
  }
  const zips = (text.match(ZIP_PATTERN) ?? []).map((zip) => zip.slice(0, 5));
  if (zips.length > 0) {
    checked++;
    if (!zips.includes(nap.postalCode.slice(0, 5)))
      mismatches.push("postalCode");
  }
  const streets = (text.match(STREET_PATTERN) ?? []).map(streetKey);
  if (streets.length > 0) {
    checked++;
    // Drop a suite or unit ("#128", "Suite 2", ", Ste 2").
    if (
      !streets.includes(
        streetKey(nap.street.split(/,|#|\b(?:suite|ste|unit|apt)\b/i)[0]),
      )
    )
      mismatches.push("street");
  }
  return { mismatches, checked };
}

/**
 * A result counts as this business when it shows its phone or street, or
 * carries its name together with its city or ZIP. A name alone matches other
 * people and businesses that share it.
 */
function mentionsBusiness(item: SerpLiveItem, nap: Nap) {
  const text = `${item.title ?? ""} ${item.description ?? ""} ${item.url ?? ""}`;
  const phones = (text.match(PHONE_PATTERN) ?? []).map(phoneDigits);
  if (phones.includes(phoneDigits(nap.phone))) return true;
  const streetOnNap = streetKey(
    nap.street.split(/,|#|\b(?:suite|ste|unit|apt)\b/i)[0],
  );
  if ((text.match(STREET_PATTERN) ?? []).map(streetKey).includes(streetOnNap))
    return true;
  const flat = compact(text);
  return (
    flat.includes(compact(nap.name)) &&
    (flat.includes(compact(nap.city)) ||
      flat.includes(nap.postalCode.slice(0, 5)))
  );
}

function plannedQueries(nap: Nap, portals: ListingPortal[]) {
  const broad = [
    {
      keyword: `"${nap.name}" ${nap.city}`,
      fallback: `${nap.name} ${nap.city} ${nap.postalCode.slice(0, 5)}`,
      depth: BROAD_DEPTH,
    },
    { keyword: `"${nap.phone}"`, depth: PHONE_DEPTH },
  ];
  const site: { keyword: string; depth: number; portals: ListingPortal[] }[] =
    [];
  for (let i = 0; i < portals.length; i += SITES_PER_QUERY) {
    const chunk = portals.slice(i, i + SITES_PER_QUERY);
    const sites = chunk
      .flatMap((portal) => portal.domains)
      .map((domain) => `site:${domain}`)
      .join(" OR ");
    site.push({
      keyword: `"${nap.name}" (${sites})`,
      depth: SITE_DEPTH,
      portals: chunk,
    });
  }
  return { broad, site };
}

const usdFor = (
  query: { keyword: string; depth: number },
  market: { locationCode: number; languageCode: string },
) => dataforseoPricing.serp.listing({ ...query, ...market });

/** Worst case: every portal needs its own `site:` search. */
export function estimateListingScan(
  nap: Nap,
  extraPortals: ListingPortal[] = [],
  market = {
    locationCode: DEFAULT_LOCATION_CODE,
    languageCode: DEFAULT_LANGUAGE_CODE,
  },
  groups?: ListingPortalGroup[],
) {
  const portals = [...portalsForGroups(groups), ...extraPortals];
  const { broad, site } = plannedQueries(nap, portals);
  const costUsd = [...broad, ...site].reduce(
    (sum, q) => sum + usdFor(q, market),
    0,
  );
  return {
    portals: portals.length,
    searches: broad.length + site.length,
    costUsd: Math.round(costUsd * 10000) / 10000,
  };
}

const storedScanSchema = z
  .object({ scanId: z.string(), createdAt: z.string() })
  .passthrough();

export async function scanListings(
  input: {
    projectId: string;
    nap: Nap;
    extraPortals?: ListingPortal[];
    maxCostUsd: number;
    locationCode: number;
    languageCode: string;
    groups?: ListingPortalGroup[];
  },
  billingCustomer: BillingCustomerContext,
) {
  const estimate = estimateListingScan(
    input.nap,
    input.extraPortals,
    {
      locationCode: input.locationCode,
      languageCode: input.languageCode,
    },
    input.groups,
  );
  if (estimate.costUsd > input.maxCostUsd) {
    throw new AppError(
      "VALIDATION_ERROR",
      `This scan costs up to $${estimate.costUsd} (${estimate.searches} searches). Show this to the user and retry with maxCostUsd set to the approved amount.`,
    );
  }
  const portals = [
    ...portalsForGroups(input.groups),
    ...(input.extraPortals ?? []),
  ];
  const client = createDataforseoClient(billingCustomer);
  // One failed or partial search must not sink the scan: keep what came
  // back and say which search was incomplete.
  const searchNotes: {
    keyword: string;
    status: "partial" | "failed";
    message?: string;
  }[] = [];
  const search = async (query: {
    keyword: string;
    depth: number;
    fallback?: string;
  }): Promise<SerpLiveItem[]> => {
    try {
      const { items, partial } = await client.serp.listing({
        keyword: query.keyword,
        depth: query.depth,
        locationCode: input.locationCode,
        languageCode: input.languageCode,
      });
      if (partial)
        searchNotes.push({ keyword: query.keyword, status: "partial" });
      return items;
    } catch (error) {
      searchNotes.push({
        keyword: query.keyword,
        status: "failed",
        message: error instanceof Error ? error.message : String(error),
      });
      // Some exact-phrase queries fail on the provider every time: try the
      // looser spelling once.
      if (query.fallback)
        return search({ keyword: query.fallback, depth: query.depth });
      return [];
    }
  };

  const { broad, site } = plannedQueries(input.nap, portals);
  // One search after the other: throttled on purpose, never a burst.
  const results: SerpLiveItem[] = [];
  for (const query of broad) results.push(...(await search(query)));
  const seen = results
    .filter((item) => item.url && mentionsBusiness(item, input.nap))
    .map((item) => item.url ?? "");
  const missing = (portal: ListingPortal) =>
    !seen.some((url) => belongsTo(url, portal));
  let searches = broad.length;
  for (const query of site) {
    if (!query.portals.some(missing)) continue;
    results.push(...(await search(query)));
    searches++;
  }

  const relevant = results.filter(
    (item) =>
      item.type === "organic" && item.url && mentionsBusiness(item, input.nap),
  );
  const ownHost = input.nap.website ? hostOf(input.nap.website) : "";

  const rows = portals.map((portal) => {
    const byUrl = new Map<string, Entry>();
    for (const item of relevant) {
      if (!belongsTo(item.url ?? "", portal)) continue;
      const key = normalizeUrl(item.url ?? "");
      if (byUrl.has(key)) continue;
      const text = `${item.title ?? ""} ${item.description ?? ""}`;
      const { mismatches } = compareToNap(text, input.nap);
      byUrl.set(key, {
        url: item.url ?? "",
        title: item.title ?? "",
        snippet: item.description ?? "",
        mismatches,
      });
    }
    const entries = [...byUrl.values()];
    const mismatches = [...new Set(entries.flatMap((e) => e.mismatches))];
    const verified = entries.some(
      (e) => compareToNap(`${e.title} ${e.snippet}`, input.nap).checked > 0,
    );
    const status: Status =
      entries.length === 0
        ? "not_found"
        : entries.length > 1
          ? "duplicate"
          : mismatches.length > 0
            ? "deviating"
            : verified
              ? "correct"
              : "unverified";
    return {
      portalId: portal.id,
      portal: portal.name,
      group: portal.group,
      status,
      mismatches,
      entries,
    };
  });

  // Websites carrying the business name that are neither its own site nor a
  // known portal: old site builders (Wix, Squarespace, GoDaddy) or copies.
  const nameKey = compact(input.nap.name);
  const otherSites = [
    ...new Set(
      relevant
        .map((item) => item.url ?? "")
        .filter((url) => {
          const host = hostOf(url);
          return (
            host &&
            host !== ownHost &&
            !host.endsWith(`.${ownHost}`) &&
            !portals.some((portal) => belongsTo(url, portal)) &&
            compact(host).includes(nameKey.slice(0, 8))
          );
        }),
    ),
  ];
  // Hosts that list the business but are not on the portal list yet.
  const unlistedHosts = [
    ...new Set(
      relevant
        .filter((item) => {
          const host = hostOf(item.url ?? "");
          return (
            host &&
            host !== ownHost &&
            !portals.some((portal) => belongsTo(item.url ?? "", portal)) &&
            !compact(host).includes(nameKey.slice(0, 8))
          );
        })
        .map((item) => hostOf(item.url ?? "")),
    ),
  ];

  const scan = {
    scanId: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    nap: input.nap,
    searches,
    estimateUsd: estimate.costUsd,
    summary: {
      portals: rows.length,
      correct: rows.filter((r) => r.status === "correct").length,
      deviating: rows.filter((r) => r.status === "deviating").length,
      duplicate: rows.filter((r) => r.status === "duplicate").length,
      unverified: rows.filter((r) => r.status === "unverified").length,
      notFound: rows.filter((r) => r.status === "not_found").length,
    },
    rows,
    otherSites,
    unlistedHosts,
    searchNotes,
  };
  await env.R2.put(
    `${PREFIX}${input.projectId}/${scan.scanId}.json`,
    JSON.stringify(scan),
    { httpMetadata: { contentType: "application/json" } },
  );
  return scan;
}

export async function getListingScan(projectId: string, scanId?: string) {
  let key = scanId ? `${PREFIX}${projectId}/${scanId}.json` : null;
  if (!key) {
    const listed = await env.R2.list({ prefix: `${PREFIX}${projectId}/` });
    const objects = [...listed.objects];
    objects.sort((a, b) => b.uploaded.getTime() - a.uploaded.getTime());
    key = objects[0]?.key ?? null;
  }
  if (!key) return null;
  const object = await env.R2.get(key);
  if (!object) return null;
  const parsed = storedScanSchema.safeParse(JSON.parse(await object.text()));
  return parsed.success ? parsed.data : null;
}
