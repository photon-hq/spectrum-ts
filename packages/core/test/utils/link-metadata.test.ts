import { afterEach, describe, expect, it, vi } from "vitest";

// `open-graph-scraper` pulls in a large dependency tree, so it must load only
// when link metadata is actually fetched, not when the core package is imported.
const scraperLoads = vi.fn();
const ogs = vi.fn();

const mockScraper = (load: () => unknown) => {
  vi.doMock("open-graph-scraper", () => {
    scraperLoads();
    return { default: load() };
  });
};

const importLinkMetadata = () => import("@/utils/link-metadata");

afterEach(() => {
  vi.resetModules();
  vi.doUnmock("open-graph-scraper");
  scraperLoads.mockReset();
  ogs.mockReset();
});

describe("fetchLinkMetadata", () => {
  it("does not load open-graph-scraper when the module is imported", async () => {
    mockScraper(() => ogs);

    await importLinkMetadata();

    expect(scraperLoads).not.toHaveBeenCalled();
  });

  it("loads open-graph-scraper on first use and maps its result", async () => {
    mockScraper(() => ogs);
    ogs.mockResolvedValue({
      error: false,
      result: {
        ogTitle: " Example ",
        ogDescription: "A page",
        ogSiteName: "Example Site",
        ogImage: [{ url: "/cover.png", type: "image/png" }],
      },
    });
    const { fetchLinkMetadata } = await importLinkMetadata();

    const metadata = await fetchLinkMetadata("https://example.com/page");

    expect(scraperLoads).toHaveBeenCalledTimes(1);
    expect(metadata).toEqual({
      title: "Example",
      summary: "A page",
      siteName: "Example Site",
      image: { url: "https://example.com/cover.png", mimeType: "image/png" },
    });
  });

  it("returns no metadata when open-graph-scraper fails to load", async () => {
    mockScraper(() => {
      throw new Error("cannot load open-graph-scraper");
    });
    const { fetchLinkMetadata } = await importLinkMetadata();

    await expect(fetchLinkMetadata("https://example.com")).resolves.toEqual({});
  });
});
