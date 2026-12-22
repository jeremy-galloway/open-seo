// Fork: read a business's name, address and phone from its own website, so a
// listing scan can start from the website alone. Only the business's own
// pages are fetched (home page, then a contact or about page if a field is
// still missing), never any portal.
import { AppError } from "@/server/lib/errors";
import {
  PHONE_PATTERN,
  STREET_PATTERN,
  ZIP_PATTERN,
  withoutPhones,
} from "@/server/features/listings/napPatterns";

export type SiteNap = {
  name?: string;
  street?: string;
  city?: string;
  postalCode?: string;
  phone?: string;
};

export type SiteNapField = keyof SiteNap;
const FIELDS: SiteNapField[] = [
  "name",
  "street",
  "city",
  "postalCode",
  "phone",
];

const MAX_BYTES = 600_000;
const FETCH_TIMEOUT_MS = 8000;
const EXTRA_PATHS = ["/contact", "/contact-us", "/about", "/about-us"];
const MAX_EXTRA_PAGES = 3;

const decode = (text: string) =>
  text
    .replace(/&amp;/g, "&")
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();

function visibleText(html: string) {
  return decode(
    html
      .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  );
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown) =>
  typeof value === "string" && value.trim() ? decode(value) : undefined;

function* walk(node: unknown): Generator<Json> {
  if (Array.isArray(node)) for (const item of node) yield* walk(item);
  else if (isObject(node)) {
    yield node;
    for (const value of Object.values(node)) yield* walk(value);
  }
}

/** Fields from schema.org JSON-LD blocks (LocalBusiness, RealEstateAgent ...). */
function fromJsonLd(html: string): SiteNap {
  const found: SiteNap = {};
  const blocks = html.matchAll(
    /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
  );
  for (const block of blocks) {
    let data: unknown;
    try {
      data = JSON.parse(block[1]);
    } catch {
      continue;
    }
    for (const node of walk(data)) {
      const address = isObject(node.address) ? node.address : undefined;
      const phone = str(node.telephone);
      if (!address && !phone) continue;
      found.name ??= str(node.name);
      found.phone ??= phone;
      if (address) {
        found.street ??= str(address.streetAddress);
        found.city ??= str(address.addressLocality);
        const zip = str(address.postalCode)?.match(ZIP_PATTERN)?.[0];
        found.postalCode ??= zip;
      }
    }
  }
  return found;
}

function fromMeta(html: string): SiteNap {
  const site = html.match(
    /<meta[^>]+property=["']og:site_name["'][^>]+content=["']([^"']+)["']/i,
  );
  if (site) return { name: decode(site[1]) };
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const first = title ? decode(title[1]).split(/\s[|\-–—]\s/)[0] : "";
  return first ? { name: first } : {};
}

/** Phone and address from tel: links and the page's visible text. */
function fromText(html: string): SiteNap {
  const found: SiteNap = {};
  const tel = html.match(/href=["']tel:([^"']+)["']/i);
  const text = visibleText(html);
  found.phone = tel
    ? decodeURIComponent(tel[1]).trim()
    : text.match(PHONE_PATTERN)?.[0];
  const plain = withoutPhones(text);
  STREET_PATTERN.lastIndex = 0;
  for (const match of plain.matchAll(STREET_PATTERN)) {
    const after = plain.slice(
      (match.index ?? 0) + match[0].length,
      (match.index ?? 0) + match[0].length + 90,
    );
    // "..., Hoover, AL 35244": city, state, ZIP right after the street.
    const place = after.match(
      /^[\s,.#\w-]{0,30}?,\s*([A-Za-z][A-Za-z .'-]{1,40}?),?\s+[A-Z]{2}\s+(\d{5})(?:-\d{4})?\b/,
    );
    if (place) {
      found.street = decode(
        `${match[0]}${after.slice(0, after.indexOf(",")).replace(/^\s+$/, "")}`,
      ).replace(/\s+,/g, ",");
      found.city = decode(place[1]);
      found.postalCode = place[2];
      break;
    }
  }
  return found;
}

/** What one page says; earlier sources win (structured data over plain text). */
export function parsePage(html: string): SiteNap {
  return { ...fromText(html), ...fromMeta(html), ...compact(fromJsonLd(html)) };
}

const compact = (nap: SiteNap): SiteNap =>
  Object.fromEntries(
    Object.entries(nap).filter(([, value]) => value !== undefined),
  );

const merge = (into: SiteNap, from: SiteNap) => {
  for (const field of FIELDS) into[field] ??= from[field];
};

const missing = (nap: SiteNap) => FIELDS.filter((field) => !nap[field]);

/** Rejects non-web schemes and hosts that point at this machine or a LAN. */
export function normalizeWebsite(website: string) {
  const withScheme = /^https?:\/\//i.test(website)
    ? website
    : `https://${website}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new AppError("VALIDATION_ERROR", `Not a website address: ${website}`);
  }
  const host = url.hostname.toLowerCase();
  const privateHost =
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "[::1]" ||
    /^(127|10|0)\./.test(host) ||
    host.startsWith("192.168.") ||
    host.startsWith("169.254.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    !host.includes(".");
  if (privateHost)
    throw new AppError(
      "VALIDATION_ERROR",
      "The website must be a public address.",
    );
  return url;
}

async function fetchHtml(url: string, fetcher: typeof fetch) {
  try {
    const response = await fetcher(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { "user-agent": "OpenSEO-listing-check", accept: "text/html" },
    });
    if (!response.ok) return null;
    if (!(response.headers.get("content-type") ?? "").includes("html"))
      return null;
    return (await response.text()).slice(0, MAX_BYTES);
  } catch {
    return null;
  }
}

/**
 * Reads the website's home page and, while name, address or phone is still
 * missing, up to three contact or about pages on the same site.
 */
export async function readSiteNap(
  website: string,
  fetcher: typeof fetch = fetch,
) {
  const home = normalizeWebsite(website);
  const found: SiteNap = {};
  const pagesRead: string[] = [];
  const read = async (url: string) => {
    const html = await fetchHtml(url, fetcher);
    if (html === null) return;
    pagesRead.push(url);
    merge(found, compact(parsePage(html)));
  };
  await read(home.toString());
  for (const path of EXTRA_PATHS.slice(0, EXTRA_PATHS.length)) {
    if (missing(found).length === 0 || pagesRead.length > MAX_EXTRA_PAGES)
      break;
    await read(new URL(path, home).toString());
  }
  return { found, pagesRead };
}
