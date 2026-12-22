import { describe, expect, it, vi } from "vitest";
import { streetKey, streetsIn, streetWithoutUnit } from "./napPatterns";
import { parsePage, readSiteNap } from "./siteNap";

const mocks = vi.hoisted(() => ({ fetchText: vi.fn() }));
vi.mock("@/server/lib/scrape", () => ({ fetchText: mocks.fetchText }));
vi.mock("@/server/lib/audit/url-policy", () => ({
  normalizeAndValidateStartUrl: async (url: string) =>
    url.startsWith("http") ? url : `https://${url}`,
}));

const jsonLdPage = `<html><head><title>Magic City Plumbing | Hoover</title>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Plumber","name":"Magic City Plumbing","telephone":"(205) 555-0142","address":{"@type":"PostalAddress","streetAddress":"100 Chase Park S #128","addressLocality":"Hoover","addressRegion":"AL","postalCode":"35244"}}</script>
</head><body>Hello</body></html>`;

const textPage = `<html><head><title>Acme Roofing - Home</title></head><body>
<a href="tel:+12055550100">Call us</a>
<footer>Acme Roofing, 4200 Valleydale Road, Birmingham, AL 35242</footer></body></html>`;

describe("street matching", () => {
  it("does not glue trailing phone digits onto the street", () => {
    const snippet =
      "Call (205) 332-5423 office. 100 CHASE PARK S, Hoover, AL 35244";
    const streets = streetsIn(snippet).map(streetKey);
    expect(streets).toEqual([streetKey("100 Chase Park S")]);
    expect(streetKey(streetWithoutUnit("100 Chase Park S #128"))).toBe(
      streets[0],
    );
  });
});

describe("parsePage", () => {
  it("reads name, phone and address from schema.org data", () => {
    expect(parsePage(jsonLdPage)).toMatchObject({
      name: "Magic City Plumbing",
      phone: "(205) 555-0142",
      street: "100 Chase Park S #128",
      city: "Hoover",
      postalCode: "35244",
    });
  });

  it("falls back to tel: links and the visible address", () => {
    expect(parsePage(textPage)).toMatchObject({
      name: "Acme Roofing",
      phone: "+12055550100",
      street: "4200 Valleydale Road",
      city: "Birmingham",
      postalCode: "35242",
    });
  });
});

const servePages = (pages: Record<string, string>, fallback: string) =>
  mocks.fetchText.mockImplementation(
    async (url: string) => pages[new URL(url).pathname] ?? fallback,
  );

describe("readSiteNap", () => {
  it("stops after the home page when everything is found", async () => {
    servePages({}, jsonLdPage);
    const { found, pagesRead } = await readSiteNap(
      "https://magiccityplumbing.com",
    );
    expect(found.name).toBe("Magic City Plumbing");
    expect(pagesRead).toHaveLength(1);
    expect(mocks.fetchText).toHaveBeenCalledTimes(1);
  });

  it("reads a contact page when the home page lacks the address", async () => {
    servePages({ "/contact": textPage }, "<title>Acme</title>");
    const { found, pagesRead } = await readSiteNap("https://acme.example");
    expect(found.street).toBe("4200 Valleydale Road");
    expect(pagesRead.length).toBeGreaterThan(1);
  });
});
