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
import { readSiteNap } from "@/server/features/listings/siteNap";
import {
  PHONE_PATTERN,
  ZIP_PATTERN,
  phoneDigits,
  streetKey,
  streetsIn,
  streetWithoutUnit,
  withoutPhones,
} from "@/server/features/listings/napPatterns";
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
/** Provider errors that are worth one more try after a short wait. */
const TRANSIENT_ERROR =
  /internal|server error|timeout|timed out|unavailable|5\d\d/i;
const RETRY_WAIT_MS = 4000;
/** At most this many extra attempts per scan, whatever fails. */
const MAX_RETRIES = 4;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * What the caller knows about the business. Only the website is needed: the
 * rest is read from the site (see siteNap.ts) and shown for confirmation. Any
 * field given here wins over what the site says.
 */
export const napSchema = z.object({
  name: z.string().trim().min(2).max(200).optional(),
  street: z.string().trim().min(2).max(200).optional(),
  postalCode: z
    .string()
    .trim()
    .regex(/^\d{5}(-\d{4})?$/)
    .optional()
    .describe("US ZIP code, 5 digits or ZIP+4."),
  city: z.string().trim().min(2).max(100).optional(),
  phone: z.string().trim().min(5).max(40).optional(),
  website: z.string().trim().max(300).optional(),
});

export type NapInput = z.infer<typeof napSchema>;

/**
 * The business as the scan compares against. Only the name is certain; a
 * field that is missing is left out of the comparison instead of failing.
 */
export type Nap = Omit<NapInput, "name"> & { name: string };

type Field = "phone" | "postalCode" | "street";
type Status =
  | "correct"
  | "deviating"
  | "duplicate"
  | "unverified"
  | "not_found"
  /** Its `site:` search failed, so absence proves nothing. */
  | "not_checked";

type Entry = {
  url: string;
  title: string;
  snippet: string;
  mismatches: Field[];
};

const compact = (text: string) =>
  text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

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
  if (nap.phone && phones.length > 0) {
    checked++;
    if (!phones.includes(phoneDigits(nap.phone))) mismatches.push("phone");
  }
  const noPhones = withoutPhones(text);
  const zips = (noPhones.match(ZIP_PATTERN) ?? []).map((zip) =>
    zip.slice(0, 5),
  );
  if (nap.postalCode && zips.length > 0) {
    checked++;
    if (!zips.includes(nap.postalCode.slice(0, 5)))
      mismatches.push("postalCode");
  }
  const streets = streetsIn(text).map(streetKey);
  if (nap.street && streets.length > 0) {
    checked++;
    if (!streets.includes(streetKey(streetWithoutUnit(nap.street))))
      mismatches.push("street");
  }
  return { mismatches, checked };
}

/**
 * A result counts as this business when it shows its phone or street, or
 * carries its name together with its city or ZIP. A name alone matches other
 * people and businesses that share it, so it only counts when the business
 * has neither a city nor a ZIP to check against.
 */
function mentionsBusiness(item: SerpLiveItem, nap: Nap) {
  const text = `${item.title ?? ""} ${item.description ?? ""} ${item.url ?? ""}`;
  if (nap.phone) {
    const phones = (text.match(PHONE_PATTERN) ?? []).map(phoneDigits);
    if (phones.includes(phoneDigits(nap.phone))) return true;
  }
  if (nap.street) {
    const streetOnNap = streetKey(streetWithoutUnit(nap.street));
    if (streetsIn(text).map(streetKey).includes(streetOnNap)) return true;
  }
  // The name alone must head the page: search pages, category pages and
  // property listings only mention it in their snippet or query string.
  if (!compact(item.title ?? "").includes(compact(nap.name))) return false;
  if (item.url?.includes("?")) return false;
  const flat = compact(text);
  const zip = nap.postalCode?.slice(0, 5);
  if (!nap.city && !zip) return true;
  return (
    (nap.city !== undefined && flat.includes(compact(nap.city))) ||
    (zip !== undefined && flat.includes(zip))
  );
}

function plannedQueries(nap: Nap, portals: ListingPortal[]) {
  const where = [nap.city, nap.postalCode?.slice(0, 5)].filter(Boolean);
  const broad: { keyword: string; depth: number; fallback?: string }[] = [
    {
      keyword: [`"${nap.name}"`, nap.city].filter(Boolean).join(" "),
      fallback: [nap.name, ...where].join(" "),
      depth: BROAD_DEPTH,
    },
  ];
  // Without a phone number there is nothing to look up by it.
  if (nap.phone) broad.push({ keyword: `"${nap.phone}"`, depth: PHONE_DEPTH });
  const site: {
    keyword: string;
    depth: number;
    fallback?: string;
    portals: ListingPortal[];
  }[] = [];
  for (let i = 0; i < portals.length; i += SITES_PER_QUERY) {
    const chunk = portals.slice(i, i + SITES_PER_QUERY);
    const sites = chunk
      .flatMap((portal) => portal.domains)
      .map((domain) => `site:${domain}`)
      .join(" OR ");
    site.push({
      keyword: `"${nap.name}" (${sites})`,
      fallback: `${nap.name} (${sites})`,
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

/**
 * The business to check: what the caller gave, completed from the website.
 * A field the caller passed always wins over what the site says.
 */
export async function resolveNap(input: NapInput) {
  const given: NapInput = Object.fromEntries(
    Object.entries(input).filter(([, value]) => value !== undefined),
  );
  const wanted = ["name", "street", "postalCode", "city", "phone"] as const;
  const needsSite = wanted.some((field) => !given[field]);
  if (!needsSite || !given.website) return finishNap(given, [], []);
  const { found, pagesRead } = await readSiteNap(given.website);
  const fromSite = wanted.filter((field) => !given[field] && found[field]);
  const merged: NapInput = { ...given };
  for (const field of fromSite) merged[field] = found[field];
  return finishNap(merged, fromSite, pagesRead);
}

function finishNap(nap: NapInput, fromSite: string[], pagesRead: string[]) {
  if (!nap.name)
    throw new AppError(
      "VALIDATION_ERROR",
      nap.website
        ? "The business name could not be read from the website. Pass nap.name."
        : "Pass nap.website, or at least nap.name.",
    );
  const absent = (["street", "postalCode", "city", "phone"] as const).filter(
    (field) => !nap[field],
  );
  return { nap: { ...nap, name: nap.name }, fromSite, pagesRead, absent };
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
  // Dollars spent on searches that came back. A search that errors out is
  // not counted (DataForSEO bills finished tasks), so retries after a provider
  // error stay inside the approved cap: none starts if it could pass it.
  let spentUsd = 0;
  let retriesLeft = MAX_RETRIES;
  const market = {
    locationCode: input.locationCode,
    languageCode: input.languageCode,
  };
  const search = async (query: {
    keyword: string;
    depth: number;
    fallback?: string;
  }): Promise<{ items: SerpLiveItem[]; failed: boolean }> => {
    const cost = usdFor(query, market);
    if (spentUsd + cost > input.maxCostUsd) {
      searchNotes.push({
        keyword: query.keyword,
        status: "failed",
        message: "skipped: it would pass the approved cost cap",
      });
      return { items: [], failed: true };
    }
    try {
      const { items, partial } = await client.serp.listing({
        keyword: query.keyword,
        depth: query.depth,
        ...market,
      });
      spentUsd += cost;
      if (partial)
        searchNotes.push({ keyword: query.keyword, status: "partial" });
      return { items, failed: false };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Provider-side errors are often momentary: wait, then try the same
      // search once more before changing its spelling.
      if (TRANSIENT_ERROR.test(message) && retriesLeft > 0) {
        retriesLeft--;
        await sleep(RETRY_WAIT_MS);
        const again = await search({ ...query, fallback: undefined });
        if (!again.failed) return again;
        // The retry already noted the failure; only the looser spelling is left.
        if (query.fallback)
          return search({ keyword: query.fallback, depth: query.depth });
        return again;
      }
      searchNotes.push({ keyword: query.keyword, status: "failed", message });
      // Some exact-phrase queries fail on the provider every time: try the
      // looser spelling once.
      if (query.fallback)
        return search({ keyword: query.fallback, depth: query.depth });
      return { items: [], failed: true };
    }
  };

  const { broad, site } = plannedQueries(input.nap, portals);
  // One search after the other: throttled on purpose, never a burst.
  const results: SerpLiveItem[] = [];
  for (const query of broad) results.push(...(await search(query)).items);
  const seen = results
    .filter((item) => item.url && mentionsBusiness(item, input.nap))
    .map((item) => item.url ?? "");
  const missing = (portal: ListingPortal) =>
    !seen.some((url) => belongsTo(url, portal));
  let searches = broad.length;
  const unchecked = new Set<string>();
  for (const query of site) {
    if (!query.portals.some(missing)) continue;
    const { items, failed } = await search(query);
    results.push(...items);
    searches++;
    if (failed) for (const portal of query.portals) unchecked.add(portal.id);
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
        ? unchecked.has(portal.id)
          ? "not_checked"
          : "not_found"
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
      notChecked: rows.filter((r) => r.status === "not_checked").length,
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
