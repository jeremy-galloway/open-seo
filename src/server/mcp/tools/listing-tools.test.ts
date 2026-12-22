import type { ListingPortalGroup } from "@/server/features/listings/portals";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { scanListingsTool } from "./listing-tools";
import { makeToolContext } from "./tool-test-support";

const mocks = vi.hoisted(() => ({
  fetchText: vi.fn(),
  getAccessibleProject: vi.fn(),
  live: vi.fn(),
  put: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({
  env: { R2: { put: mocks.put, list: vi.fn(), get: vi.fn() } },
}));
vi.mock("@/server/features/projects/services/ProjectService", () => ({
  ProjectService: {
    getAccessibleProject: mocks.getAccessibleProject,
  },
}));
vi.mock("@/server/auth/repositories/AuthRepository", () => ({
  AuthRepository: { getMembership: vi.fn() },
}));
vi.mock("@/server/lib/scrape", () => ({ fetchText: mocks.fetchText }));
vi.mock("@/server/lib/audit/url-policy", () => ({
  normalizeAndValidateStartUrl: async (url: string) => url,
}));
vi.mock("@/server/lib/dataforseo", () => ({
  createDataforseoClient: () => ({ serp: { listing: mocks.live } }),
}));

const nap = {
  name: "Magic City Plumbing",
  street: "100 Chase Park S #128",
  postalCode: "35244",
  city: "Hoover",
  phone: "(205) 555-0142",
  website: "https://magiccityplumbing.com",
};

const organic = (url: string, title: string, description: string) => ({
  type: "organic",
  url,
  domain: new URL(url).hostname,
  title,
  description,
});

describe("scan_listings", () => {
  beforeEach(() => {
    mocks.getAccessibleProject.mockResolvedValue({
      id: "project_1",
      locationCode: 2840,
      languageCode: "en",
    });
    const broad = '"Magic City Plumbing" Hoover';
    mocks.live.mockImplementation(async ({ keyword }: { keyword: string }) => {
      if (keyword.startsWith('"(205)')) throw new Error("Task failed");
      return {
        partial: keyword === broad,
        items:
          keyword === broad
            ? [
                organic(
                  "https://www.yellowpages.com/hoover-al/mip/1",
                  "Magic City Plumbing",
                  "200 Oak Ave, Birmingham, AL 35203 (205) 555-0199",
                ),
                organic(
                  "https://www.manta.com/a",
                  "Magic City Plumbing Hoover",
                  "100 Chase Park S, Hoover, AL 35244",
                ),
                organic(
                  "https://www.manta.com/b",
                  "Magic City Plumbing LLC",
                  "Plumber in Hoover",
                ),
                organic(
                  "https://www.bbb.org/x",
                  "Magic City Plumbing",
                  "100 Chase Park South Ste 128, Hoover, AL 35244-1234, 205-555-0142",
                ),
                organic(
                  "https://www.google.com/maps/place/Magic+City+Plumbing",
                  "Magic City Plumbing",
                  "Hoover, AL",
                ),
                organic(
                  "https://www.google.com/search?q=magic+city+plumbing",
                  "Magic City Plumbing - Google Search",
                  "Results",
                ),
                organic(
                  "https://magiccityplumbing.wixsite.com/home",
                  "Magic City Plumbing",
                  "Plumbing in Hoover, AL",
                ),
                organic(
                  "https://www.yelp.com/search?find_desc=Magic+City+Plumbing&find_loc=Hoover",
                  "Top 10 Best Magic City Plumbing near Hoover, AL",
                  "Yelp search results",
                ),
                organic(
                  "https://www.mapquest.com/hoover/35244",
                  "Plumbers in Hoover, AL",
                  "Listed by Magic City Plumbing, Hoover, AL 35244",
                ),
                organic(
                  "https://nextdoor.com/pages/magic-city-plumbing-dallas",
                  "Magic City Plumbing",
                  "Dallas, TX",
                ),
                organic(
                  "https://plumbers-of-alabama.com/magic-city-plumbing",
                  "Magic City Plumbing",
                  "Hoover plumbers",
                ),
                organic(
                  "https://magiccityplumbing.com/",
                  "Magic City Plumbing",
                  "Home",
                ),
              ]
            : [],
      };
    });
  });

  it("marks portals as not checked when their site search fails", async () => {
    vi.useFakeTimers();
    mocks.live.mockRejectedValue(new Error("Internal Server Error"));
    const run = scanListingsTool.handler(
      { projectId: "project_1", nap, maxCostUsd: 5 },
      makeToolContext(),
    );
    await vi.advanceTimersByTimeAsync(120_000);
    const result = await run;
    vi.useRealTimers();
    const { scan } = z
      .object({
        scan: z.object({
          rows: z.array(z.object({ status: z.string() })),
          summary: z.object({ notFound: z.number(), notChecked: z.number() }),
        }),
      })
      .parse(result.structuredContent);
    expect(scan.summary.notFound).toBe(0);
    expect(scan.summary.notChecked).toBe(scan.rows.length);
  });

  it("returns the estimate without searching when no budget is approved", async () => {
    const result = await scanListingsTool.handler(
      { projectId: "project_1", nap },
      makeToolContext(),
    );
    expect(mocks.live).not.toHaveBeenCalled();
    expect(result.structuredContent).toHaveProperty("estimate.searches");
  });

  it("leaves industry portals out of the estimate unless their group is asked for", async () => {
    const estimate = async (groups?: ListingPortalGroup[]) => {
      const result = await scanListingsTool.handler(
        { projectId: "project_1", nap, groups },
        makeToolContext(),
      );
      return z
        .object({ estimate: z.object({ portals: z.number() }) })
        .parse(result.structuredContent).estimate.portals;
    };
    const universal = await estimate();
    expect(universal).toBe(
      await estimate(["core", "trust", "directory", "reviews"]),
    );
    expect(await estimate(["real-estate"])).toBe(5);
    expect(
      await estimate(["core", "trust", "directory", "reviews", "real-estate"]),
    ).toBe(universal + 5);
    expect(await estimate(["home-services"])).toBe(7);
  });

  it("does not scan Zillow or Angi for a plain scan, but does when asked", async () => {
    const ids = async (groups?: ListingPortalGroup[]) => {
      const result = await scanListingsTool.handler(
        { projectId: "project_1", nap, maxCostUsd: 5, groups },
        makeToolContext(),
      );
      const { scan } = z
        .object({
          scan: z.object({ rows: z.array(z.object({ portalId: z.string() })) }),
        })
        .parse(result.structuredContent);
      return scan.rows.map((row) => row.portalId);
    };
    const plain = await ids();
    expect(plain).not.toContain("zillow");
    expect(plain).not.toContain("angi");
    expect(plain).not.toContain("alabamahvacdirectory");
    expect(plain).toContain("yelp");
    expect(await ids(["real-estate"])).toContain("zillow");
  });

  it("starts from the website alone, reads the rest and asks for confirmation", async () => {
    const page = `<title>Magic City Plumbing</title><script type="application/ld+json">{"@type":"Plumber","name":"Magic City Plumbing","telephone":"(205) 555-0142","address":{"streetAddress":"100 Chase Park S","addressLocality":"Hoover","postalCode":"35244"}}</script>`;
    mocks.fetchText.mockResolvedValue(page);
    try {
      const result = await scanListingsTool.handler(
        {
          projectId: "project_1",
          nap: { website: "https://magiccityplumbing.com" },
        },
        makeToolContext(),
      );
      expect(mocks.live).not.toHaveBeenCalled();
      const out = z
        .object({
          nap: z.object({
            name: z.string(),
            phone: z.string(),
            street: z.string(),
          }),
          readFromSite: z.array(z.string()),
        })
        .parse(result.structuredContent);
      expect(out.nap).toMatchObject({
        name: "Magic City Plumbing",
        phone: "(205) 555-0142",
        street: "100 Chase Park S",
      });
      expect(out.readFromSite).toEqual(
        expect.arrayContaining(["name", "street", "phone"]),
      );
    } finally {
    }
  });

  it("compares only the fields it has when street and phone are unknown", async () => {
    const result = await scanListingsTool.handler(
      {
        projectId: "project_1",
        nap: { name: "Magic City Plumbing", city: "Hoover" },
        maxCostUsd: 5,
      },
      makeToolContext(),
    );
    const { scan } = z
      .object({
        scan: z.object({
          rows: z.array(z.object({ portalId: z.string(), status: z.string() })),
        }),
      })
      .parse(result.structuredContent);
    // No phone: no search by phone number.
    const keywords = mocks.live.mock.calls.map(
      ([arg]) => z.object({ keyword: z.string() }).parse(arg).keyword,
    );
    expect(keywords.some((keyword) => keyword.startsWith('"(205)'))).toBe(
      false,
    );
    expect(scan.rows.length).toBeGreaterThan(0);
  });

  it("retries a provider error once after a wait and keeps the result", async () => {
    vi.useFakeTimers();
    try {
      const broad = '"Magic City Plumbing" Hoover';
      let tries = 0;
      mocks.live.mockImplementation(
        async ({ keyword }: { keyword: string }) => {
          if (keyword === broad && tries++ === 0)
            throw new Error("Internal SE Server Error.");
          return { partial: false, items: [] };
        },
      );
      const run = scanListingsTool.handler(
        { projectId: "project_1", nap, maxCostUsd: 5 },
        makeToolContext(),
      );
      await vi.advanceTimersByTimeAsync(10_000);
      const result = await run;
      const { scan } = z
        .object({
          scan: z.object({
            searchNotes: z.array(z.object({ keyword: z.string() })),
            summary: z.object({ notChecked: z.number() }),
          }),
        })
        .parse(result.structuredContent);
      expect(tries).toBe(2);
      expect(scan.searchNotes).toEqual([]);
      expect(scan.summary.notChecked).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not start a retry that would pass the approved cap", async () => {
    vi.useFakeTimers();
    try {
      mocks.live.mockImplementation(async () => {
        throw new Error("Internal SE Server Error.");
      });
      const estimate = await scanListingsTool.handler(
        { projectId: "project_1", nap },
        makeToolContext(),
      );
      const { estimate: e } = z
        .object({ estimate: z.object({ costUsd: z.number() }) })
        .parse(estimate.structuredContent);
      const run = scanListingsTool.handler(
        { projectId: "project_1", nap, maxCostUsd: e.costUsd },
        makeToolContext(),
      );
      await vi.advanceTimersByTimeAsync(60_000);
      await run;
      // Failed searches are not billed, so the guard allows the 4 retries but no more.
      const retriedOnce = mocks.live.mock.calls.length;
      expect(retriedOnce).toBeLessThanOrEqual(1 + 1 + 6 + 4 + 8);
    } finally {
      vi.useRealTimers();
    }
  });

  it("finds wrong data, duplicates, old sites and unlisted portals", async () => {
    const result = await scanListingsTool.handler(
      { projectId: "project_1", nap, maxCostUsd: 5 },
      makeToolContext(),
    );

    const { scan } = z
      .object({
        scan: z.object({
          rows: z.array(
            z.object({
              portalId: z.string(),
              status: z.string(),
              mismatches: z.array(z.string()),
            }),
          ),
          otherSites: z.array(z.string()),
          unlistedHosts: z.array(z.string()),
          searchNotes: z.array(
            z.object({
              keyword: z.string(),
              status: z.string(),
              message: z.string().optional(),
            }),
          ),
        }),
      })
      .parse(result.structuredContent);
    const byPortal = Object.fromEntries(
      scan.rows.map((row) => [row.portalId, row]),
    );
    expect(byPortal.yellowpages).toMatchObject({
      status: "deviating",
      mismatches: ["phone", "postalCode", "street"],
    });
    expect(byPortal.manta).toMatchObject({ status: "duplicate" });
    expect(byPortal.bbb).toMatchObject({ status: "correct" });
    expect(byPortal["google-business-profile"]).toMatchObject({
      // The google.com/search result must not count as a second entry.
      status: "unverified",
    });
    // A search page, and a page that only mentions the name in its snippet.
    expect(byPortal.yelp).toMatchObject({ status: "not_found" });
    expect(byPortal.mapquest).toMatchObject({ status: "not_found" });
    // Same name, other city: not this business.
    expect(byPortal.nextdoor).toMatchObject({ status: "not_found" });
    expect(scan.otherSites).toEqual([
      "https://magiccityplumbing.wixsite.com/home",
    ]);
    expect(scan.unlistedHosts).toEqual(["plumbers-of-alabama.com"]);
    expect(scan.searchNotes).toEqual([
      { keyword: '"Magic City Plumbing" Hoover', status: "partial" },
      { keyword: '"(205) 555-0142"', status: "failed", message: "Task failed" },
    ]);
    expect(mocks.put).toHaveBeenCalledOnce();
  });
});
