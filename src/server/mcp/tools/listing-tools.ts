// Ported from ypsum/open-seo: directory listing check over MCP.
import { z } from "zod";
import {
  estimateListingScan,
  getListingScan,
  napSchema,
  resolveNap,
  scanListings,
} from "@/server/features/listings/listingScan";
import {
  DEFAULT_PORTAL_GROUPS,
  INDUSTRY_PORTAL_GROUPS,
  LISTING_PORTALS,
  type ListingPortalGroup,
} from "@/server/features/listings/portals";
import { buildProjectMeta } from "@/server/mcp/context";
import { mcpResponse } from "@/server/mcp/formatters";
import {
  looseObjectOutputSchema,
  optionalMetaOutputSchema,
} from "@/server/mcp/output-schemas";
import { withMcpProjectAuth } from "@/server/mcp/project-auth";
import { projectIdSchema } from "@/server/mcp/schemas";

const groupsSchema = z
  .array(
    z.enum([
      "core",
      "trust",
      "directory",
      "reviews",
      "real-estate",
      "home-services",
    ]),
  )
  .min(1)
  .optional()
  .describe(
    "Portal groups to check. Default: core, trust, directory and reviews (any business). Add real-estate for realtors and real estate vendors, home-services for trades. Use list_listing_portals to see each group.",
  );

const extraPortalSchema = z.object({
  name: z.string().trim().min(1).max(100),
  domain: z
    .string()
    .trim()
    .min(3)
    .max(253)
    .describe("Host, e.g. example-directory.com"),
});

const STATUS_LABEL: Record<string, string> = {
  correct: "correct",
  deviating: "DEVIATING",
  duplicate: "DUPLICATE",
  unverified: "found, not verifiable from Google",
  not_found: "not found",
  not_checked: "NOT CHECKED (its search failed)",
};

export const listListingPortalsTool = {
  name: "list_listing_portals",
  config: {
    title: "List listing portals",
    description:
      "Lists the directories, review sites and industry portals the listing check covers, with their domains and group. Uses no credits.",
    inputSchema: { projectId: projectIdSchema },
    outputSchema: z
      .object({
        portals: z.array(looseObjectOutputSchema),
        ...optionalMetaOutputSchema,
      })
      .passthrough(),
    annotations: {
      readOnlyHint: true,
      openWorldHint: false,
      destructiveHint: false,
    },
  },
  handler: withMcpProjectAuth(async (args: { projectId: string }, context) =>
    mcpResponse({
      text: [
        "Checked by default (any business):",
        ...LISTING_PORTALS.filter((portal) =>
          DEFAULT_PORTAL_GROUPS.includes(portal.group),
        ).map(
          (portal) =>
            `- ${portal.name} (${portal.group}): ${portal.domains.join(", ")}`,
        ),
        "",
        "Optional, only when you pass the group in groups:",
        ...LISTING_PORTALS.filter((portal) =>
          INDUSTRY_PORTAL_GROUPS.includes(portal.group),
        ).map(
          (portal) =>
            `- ${portal.name} (${portal.group}): ${portal.domains.join(", ")}`,
        ),
      ].join("\n"),
      meta: buildProjectMeta(context, args.projectId, `/p/${args.projectId}`),
      structuredContent: { portals: LISTING_PORTALS },
    }),
  ),
};

const scanInput = {
  projectId: projectIdSchema,
  nap: napSchema.describe(
    "The business as it should appear everywhere. Only website is needed: name, street, ZIP code (postalCode), city and phone are read from the site and shown back for confirmation. Pass any field to override what the site says. A field that is neither passed nor found is left out of the comparison.",
  ),
  groups: groupsSchema,
  extraPortals: z
    .array(extraPortalSchema)
    .max(30)
    .optional()
    .describe("Project-specific portals to check in addition to the list."),
  maxCostUsd: z
    .number()
    .positive()
    .optional()
    .describe(
      "Most USD the user approved. Omit to get the estimate without scanning.",
    ),
} as const;

type ScanArgs = z.infer<z.ZodObject<typeof scanInput>>;

export const scanListingsTool = {
  name: "scan_listings",
  config: {
    title: "Scan directory listings",
    description:
      "Checks where a business is listed across US directories, review sites and industry portals, through Google results only (one business at a time, searches run one after another, no crawling of the portals). Per portal: correct, DEVIATING (phone, ZIP code or street differ from the given data), DUPLICATE (several entries), found but not verifiable, or not found, each with the entry URL and snippet. Also lists other websites carrying the business name (old site builders, copies) and hosts that list the business but are not on the portal list yet. Call without maxCostUsd to get the estimate; spends credits when maxCostUsd covers it. Saved per project; read again with get_listing_scan.",
    inputSchema: scanInput,
    outputSchema: z
      .object({
        estimate: looseObjectOutputSchema.optional(),
        scan: looseObjectOutputSchema.optional(),
        ...optionalMetaOutputSchema,
      })
      .passthrough(),
    annotations: {
      readOnlyHint: false,
      openWorldHint: true,
      destructiveHint: false,
    },
  },
  handler: withMcpProjectAuth(async (args: ScanArgs, context) => {
    const extraPortals = (args.extraPortals ?? []).map((extra) => ({
      id: `extra:${extra.domain}`,
      name: extra.name,
      group: "directory" as const,
      domains: [extra.domain.toLowerCase().replace(/^www\./, "")],
    }));
    const meta = buildProjectMeta(
      context,
      args.projectId,
      `/p/${args.projectId}`,
    );
    const { nap, fromSite, pagesRead, absent } = await resolveNap(args.nap);
    if (args.maxCostUsd == null) {
      const estimate = estimateListingScan(
        nap,
        extraPortals,
        {
          locationCode: context.project.locationCode,
          languageCode: context.project.languageCode,
        },
        args.groups as ListingPortalGroup[] | undefined,
      );
      return mcpResponse({
        text: [
          describeNap(nap, fromSite, pagesRead, absent),
          `Scanning ${estimate.portals} portals takes up to ${estimate.searches} Google searches, at most ${estimate.costUsd}. Retry with maxCostUsd after the user approves.`,
        ].join("\n"),
        meta,
        structuredContent: { estimate, nap, readFromSite: fromSite },
      });
    }
    const scan = await scanListings(
      {
        projectId: args.projectId,
        nap,
        extraPortals,
        groups: args.groups as ListingPortalGroup[] | undefined,
        maxCostUsd: args.maxCostUsd,
        locationCode: context.project.locationCode,
        languageCode: context.project.languageCode,
      },
      context.billing,
    );
    return mcpResponse({
      text: renderScan(scan),
      meta,
      structuredContent: { scan },
    });
  }),
};

function describeNap(
  nap: Awaited<ReturnType<typeof resolveNap>>["nap"],
  fromSite: string[],
  pagesRead: string[],
  absent: string[],
) {
  const shown = [
    `name: ${nap.name}`,
    nap.street ? `street: ${nap.street}` : null,
    nap.city ? `city: ${nap.city}` : null,
    nap.postalCode ? `ZIP: ${nap.postalCode}` : null,
    nap.phone ? `phone: ${nap.phone}` : null,
  ].filter(Boolean);
  return [
    `Checking against: ${shown.join(" | ")}`,
    fromSite.length > 0
      ? `Read from ${pagesRead.join(", ")}: ${fromSite.join(", ")}. Confirm these are right, or pass them in nap to override.`
      : null,
    absent.length > 0
      ? `Not known, so left out of the comparison: ${absent.join(", ")}.`
      : null,
  ]
    .filter(Boolean)
    .join("\n");
}

function renderScan(scan: Awaited<ReturnType<typeof scanListings>>) {
  const found = scan.rows.filter(
    (row) => row.status !== "not_found" && row.status !== "not_checked",
  );
  const unchecked = scan.rows.filter((row) => row.status === "not_checked");
  return [
    `Listing scan ${scan.scanId} (${scan.searches} searches): ${scan.summary.correct} correct, ${scan.summary.deviating} deviating, ${scan.summary.duplicate} duplicate, ${scan.summary.unverified} not verifiable, ${scan.summary.notFound} not found${scan.summary.notChecked > 0 ? `, ${scan.summary.notChecked} NOT CHECKED because their search failed` : ""}.`,
    ...found.map(
      (row) =>
        `- ${row.portal}: ${STATUS_LABEL[row.status]}${row.mismatches.length > 0 ? ` (${row.mismatches.join(", ")})` : ""} · ${row.entries.map((entry) => entry.url).join(" , ")}`,
    ),
    ...(unchecked.length > 0
      ? [
          `Not checked, run the scan again: ${unchecked.map((row) => row.portal).join(", ")}`,
        ]
      : []),
    ...(scan.otherSites.length > 0
      ? [`Other websites with the business name: ${scan.otherSites.join(", ")}`]
      : []),
    ...scan.searchNotes.map(
      (note) =>
        `Note: search ${note.keyword} ${note.status === "partial" ? "returned only part of its pages" : `failed (${note.message ?? "unknown error"})`}; its portals show as not checked, not as not found.`,
    ),
    ...(scan.unlistedHosts.length > 0
      ? [
          `Also listed on (not on the portal list): ${scan.unlistedHosts.join(", ")}`,
        ]
      : []),
  ].join("\n");
}

export const getListingScanTool = {
  name: "get_listing_scan",
  config: {
    title: "Get listing scan",
    description:
      "Returns a saved listing scan of the project: the latest one, or the one with scanId. Uses no credits.",
    inputSchema: {
      projectId: projectIdSchema,
      scanId: z.uuid().optional().describe("Scan ID; defaults to the latest."),
    },
    outputSchema: z
      .object({
        scan: looseObjectOutputSchema.nullable(),
        ...optionalMetaOutputSchema,
      })
      .passthrough(),
    annotations: {
      readOnlyHint: true,
      openWorldHint: false,
      destructiveHint: false,
    },
  },
  handler: withMcpProjectAuth(
    async (args: { projectId: string; scanId?: string }, context) => {
      const scan = await getListingScan(args.projectId, args.scanId);
      return mcpResponse({
        text: scan
          ? JSON.stringify(scan).slice(0, 20000)
          : "No listing scan yet for this project.",
        meta: buildProjectMeta(context, args.projectId, `/p/${args.projectId}`),
        structuredContent: { scan },
      });
    },
  ),
};
