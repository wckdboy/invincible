/*
 * The apps' update feeds as invincible.sh serves them (public/mac/appcast.xml, public/android/latest.json), read as pure
 * functions of the files' text. The first Invincible's Mac and Android apps read these feeds for updates, and its release
 * scripts write them; the site serves them as committed (scripts/check.ts), and the tests hold what is committed to a
 * release's shape. A feed that isn't one fails the tests, rather than reaching an app.
 */

/** A release of an app, as its feed says it. */
export interface Release {
  version: string;
  build: string;
  url: string;
  bytes: number;
  /** When it was published: an ISO date (UTC). */
  date: string;
}

/**
 * The Mac app's feed (apps/apple/scripts/mac-release.sh writes it with each release): its newest build, or null while it
 * offers none (an empty channel, until the first release). It must link to the repository's own releases.
 */
export function readAppcast(xml: string, repo: string): (Release & { macOS: string }) | null {
  if (!/<rss\b[^>]*>[\s\S]*<channel>[\s\S]*<\/channel>[\s\S]*<\/rss>/.test(xml)) throw new Error("the Mac's feed isn't an RSS channel");
  const item = /<item>([\s\S]*?)<\/item>/.exec(xml)?.[1];
  if (item === undefined) return null;
  const field = (pattern: RegExp): string => {
    const found = pattern.exec(item)?.[1];
    if (!found) throw new Error(`the Mac's feed has no ${pattern.source}`);
    return found;
  };
  const url = field(/<enclosure\b[^>]*\burl="([^"]+)"/);
  if (!url.startsWith(`https://github.com/${repo}/releases/download/`)) throw new Error(`the Mac's feed links outside the repository's releases: ${url}`);
  const date = new Date(field(/<pubDate>([^<]+)<\/pubDate>/));
  if (Number.isNaN(date.getTime())) throw new Error("the Mac's feed has a date it can't read");
  return {
    version: field(/<sparkle:shortVersionString>([^<]+)</),
    build: field(/<sparkle:version>([^<]+)</),
    macOS: field(/<sparkle:minimumSystemVersion>([^<]+)</).replace(/\.0$/, ""),
    url,
    bytes: Number(field(/<enclosure\b[^>]*\blength="(\d+)"/)),
    date: date.toISOString(),
  };
}

/**
 * Android's record (apps/android/scripts/publish.sh writes it with each release, and the app reads it for updates): its
 * newest signed APK, or null while there is none (an empty object, until the first release). It must link to the
 * repository's own releases.
 */
export function readAndroid(json: string, repo: string): (Release & { sha256: string; certificate: string; minSdk: number }) | null {
  const a = JSON.parse(json) as Record<string, unknown>;
  if (!a || typeof a !== "object" || Array.isArray(a)) throw new Error("Android's record isn't an object");
  if (Object.keys(a).length === 0) return null;
  const text = (key: string): string => {
    if (typeof a[key] !== "string" || !a[key]) throw new Error(`Android's record has no ${key}`);
    return a[key] as string;
  };
  const url = text("url");
  if (!url.startsWith(`https://github.com/${repo}/releases/download/`)) throw new Error(`Android's record links outside the repository's releases: ${url}`);
  if (typeof a.size !== "number" || typeof a.minSdk !== "number") throw new Error("Android's record has no size or minSdk");
  const date = new Date(text("date"));
  if (Number.isNaN(date.getTime())) throw new Error("Android's record has a date it can't read");
  if (!/^[0-9a-f]{64}$/.test(text("sha256"))) throw new Error("Android's record has no SHA-256 of its APK");
  return { version: text("version"), build: text("build"), url, bytes: a.size, date: date.toISOString(), sha256: text("sha256"), certificate: text("certificate"), minSdk: a.minSdk };
}

/** The oldest Android the app runs on (its build's minSdk). */
export function readAndroidMinSdk(gradle: string): number {
  const sdk = Number(/^\s*minSdk = (\d+)$/m.exec(gradle)?.[1]);
  if (!Number.isInteger(sdk) || sdk < 21) throw new Error("the Android app's build names no minSdk");
  return sdk;
}
