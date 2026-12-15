import { type FetchedBytes, fetchUrlBytes } from "./io";

export interface LinkMetadata {
  image?: { mimeType?: string; url: string };
  siteName?: string;
  summary?: string;
  title?: string;
}

export type FetchedImage = FetchedBytes;

const DEFAULT_TIMEOUT_MS = 5000;
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 " +
  "(KHTML, like Gecko) Version/17.0 Safari/605.1.15 spectrum-ts/richlink";

const normaliseImageUrl = (raw: string, base: string): string | undefined => {
  try {
    return new URL(raw, base).toString();
  } catch {
    return;
  }
};

const cleanString = (v: string | undefined): string | undefined => {
  if (typeof v !== "string") {
    return;
  }
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

export const fetchLinkMetadata = async (url: string): Promise<LinkMetadata> => {
  try {
    // Loaded on first use: the scraper's dependency tree is large, and most
    // apps that import the core never fetch link metadata.
    const { default: ogs } = await import("open-graph-scraper");
    const result = await ogs({
      url,
      timeout: DEFAULT_TIMEOUT_MS,
      fetchOptions: { headers: { "User-Agent": USER_AGENT } },
    });
    if (result.error) {
      return {};
    }
    const {
      ogTitle,
      ogDescription,
      ogImage,
      ogSiteName,
      twitterTitle,
      twitterDescription,
      twitterImage,
    } = result.result;

    const title = cleanString(ogTitle) ?? cleanString(twitterTitle);
    const summary =
      cleanString(ogDescription) ?? cleanString(twitterDescription);
    const siteName = cleanString(ogSiteName);

    const imageCandidate = ogImage?.[0] ?? twitterImage?.[0];
    const resolved = imageCandidate
      ? normaliseImageUrl(imageCandidate.url, url)
      : undefined;
    const image =
      imageCandidate && resolved
        ? {
            url: resolved,
            mimeType:
              "type" in imageCandidate &&
              typeof imageCandidate.type === "string"
                ? imageCandidate.type
                : undefined,
          }
        : undefined;

    return { title, summary, siteName, image };
  } catch {
    return {};
  }
};

export const fetchImage = (url: string): Promise<FetchedImage> =>
  fetchUrlBytes(new URL(url), {
    timeoutMs: DEFAULT_TIMEOUT_MS,
    headers: { "User-Agent": USER_AGENT },
  });
