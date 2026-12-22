// US directories, review sites and home-service portals the listing check
// looks for. Ported from ypsum/open-seo, which ships a German list. Extend
// here; projects add their own per scan (extraPortals). Every portal is
// checked through Google results only: one search per business, throttled, no
// crawling of the directories themselves.

export type ListingPortalGroup =
  | "core"
  | "trust"
  | "directory"
  | "home-services"
  | "reviews"
  | "real-estate";

export type ListingPortal = {
  id: string;
  name: string;
  /**
   * Matched as the host or any subdomain of it. An entry with a path
   * ("google.com/maps") only matches URLs under that path.
   */
  domains: string[];
  group: ListingPortalGroup;
};

const portal = (
  id: string,
  name: string,
  group: ListingPortalGroup,
  ...domains: string[]
): ListingPortal => ({ id, name, group, domains });

export const LISTING_PORTALS: ListingPortal[] = [
  portal(
    "google-business-profile",
    "Google Business Profile",
    "core",
    "google.com/maps",
  ),
  portal("bing-places", "Bing Places", "core", "bingplaces.com"),
  portal("apple-business-connect", "Apple Maps", "core", "maps.apple.com"),
  portal("facebook", "Facebook", "core", "facebook.com"),
  portal("yelp", "Yelp", "core", "yelp.com"),
  portal("bbb", "Better Business Bureau", "trust", "bbb.org"),
  portal("yellowpages", "Yellow Pages", "directory", "yellowpages.com"),
  portal("manta", "Manta", "directory", "manta.com"),
  portal("superpages", "Superpages", "directory", "superpages.com"),
  portal("citysearch", "Citysearch", "directory", "citysearch.com"),
  portal("whitepages", "Whitepages", "directory", "whitepages.com"),
  portal("mapquest", "MapQuest", "directory", "mapquest.com"),
  portal("foursquare", "Foursquare", "directory", "foursquare.com"),
  portal("nextdoor", "Nextdoor", "directory", "nextdoor.com"),
  portal(
    "chamberofcommerce",
    "ChamberofCommerce.com",
    "directory",
    "chamberofcommerce.com",
  ),
  portal("hotfrog", "Hotfrog", "directory", "hotfrog.com"),
  portal("cylex", "Cylex", "directory", "cylex-usa.com"),
  portal("brownbook", "Brownbook", "directory", "brownbook.net"),
  portal("merchantcircle", "MerchantCircle", "directory", "merchantcircle.com"),
  portal("angi", "Angi", "home-services", "angi.com"),
  portal("homeadvisor", "HomeAdvisor", "home-services", "homeadvisor.com"),
  portal("thumbtack", "Thumbtack", "home-services", "thumbtack.com"),
  portal("houzz", "Houzz", "home-services", "houzz.com"),
  portal("porch", "Porch", "home-services", "porch.com"),
  portal("networx", "Networx", "home-services", "networx.com"),
  portal("buildzoom", "BuildZoom", "home-services", "buildzoom.com"),
  portal("zillow", "Zillow", "real-estate", "zillow.com"),
  portal("realtor", "Realtor.com", "real-estate", "realtor.com"),
  portal("homes", "Homes.com", "real-estate", "homes.com"),
  portal("redfin", "Redfin", "real-estate", "redfin.com"),
  portal("trulia", "Trulia", "real-estate", "trulia.com"),
  portal("trustpilot", "Trustpilot", "reviews", "trustpilot.com"),
];

/** Groups every business is checked against, whatever its industry. */
export const DEFAULT_PORTAL_GROUPS: ListingPortalGroup[] = [
  "core",
  "trust",
  "directory",
  "reviews",
];

/** Industry groups, checked only when the caller asks for them. */
export const INDUSTRY_PORTAL_GROUPS: ListingPortalGroup[] = [
  "real-estate",
  "home-services",
];

/**
 * The portals for the requested groups. With none given, only the universal
 * groups: industry portals (Zillow, Angi ...) never apply by default.
 */
export function portalsForGroups(
  groups: ListingPortalGroup[] = DEFAULT_PORTAL_GROUPS,
) {
  return LISTING_PORTALS.filter((entry) => groups.includes(entry.group));
}
