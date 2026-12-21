import { describe, expect, it, vi } from "vitest";

vi.mock("@/server/lib/runtime-env", () => ({
  getOptionalEnvValue: vi.fn(async () => undefined),
  getRequiredEnvValue: vi.fn(async () => "test-api-key"),
}));

import { fetchListingSerp } from "@/server/lib/dataforseo/listingSerp";

describe("listing SERP", () => {
  it("keeps the items of a task completed with partial results", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        Response.json({
          status_code: 20000,
          tasks: [
            {
              status_code: 40104,
              status_message:
                "Task completed with partial results. Some pages could not be retrieved after several retry attempts.",
              path: ["v3", "serp", "google", "organic", "live", "advanced"],
              cost: 0.006,
              result: [
                {
                  items: [
                    {
                      type: "organic",
                      url: "https://www.gelbeseiten.de/gsbiz/1",
                      title: "Miss Cherry Coco",
                    },
                  ],
                },
              ],
            },
          ],
        }),
      ),
    );

    const response = await fetchListingSerp({
      keyword: '"Miss Cherry Coco" Neuss',
      locationCode: 2276,
      languageCode: "de",
      depth: 50,
    });

    expect(response.data).toEqual({
      partial: true,
      items: [
        {
          type: "organic",
          url: "https://www.gelbeseiten.de/gsbiz/1",
          title: "Miss Cherry Coco",
        },
      ],
    });
    expect(response.billing.costUsd).toBe(0.006);
  });

  it("rebuilds the real address from the breadcrumb of a Google redirect link", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        Response.json({
          status_code: 20000,
          tasks: [
            {
              status_code: 20000,
              status_message: "Ok.",
              path: ["v3", "serp", "google", "organic", "live", "advanced"],
              cost: 0.002,
              result: [
                {
                  items: [
                    {
                      type: "organic",
                      url: "https://google.com/goto?url=CAES123",
                      domain: "google.com",
                      breadcrumb: "https://www.zillow.com › Alabama › Hoover",
                      title:
                        "Jeremy Galloway - Real Estate Agent in Hoover, AL",
                    },
                  ],
                },
              ],
            },
          ],
        }),
      ),
    );

    const response = await fetchListingSerp({
      keyword: '"Jeremy Galloway" Hoover',
      locationCode: 2840,
      languageCode: "en",
      depth: 10,
    });

    expect(response.data.items[0]).toMatchObject({
      url: "https://www.zillow.com/alabama/hoover",
      domain: "zillow.com",
    });
  });
});
