import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readAndroid, readAndroidMinSdk, readAppcast } from "../src/lib/read.ts";

/*
 * The apps' update feeds invincible.sh serves (src/lib/read.ts): the feeds as committed, and what a release writes into
 * them. A feed that isn't a release's fails here, never reaching an app.
 */

const ROOT = resolve(import.meta.dir, "../../..");
const file = (path: string) => readFileSync(join(ROOT, path), "utf8");
const REPO = "wckdboy/invincible";
/** The SHA-256 of the certificate of Invincible for Android's release key, as apksigner prints it (public, on every release). */
const ANDROID_RELEASE_CERTIFICATE = "195ea4ab1e0e52b7a04c01c87a5f338d7c596534e4982a6be52ca1d5e64e05a6";

describe("the apps' feeds", () => {
  test("as committed: each feed is a release's, the Mac's signed for Sparkle, Android's with the release key", () => {
    // (The Mac's first release was mac-202611301019, 30 November 2026: until then its channel was empty.)
    const appcast = file("apps/site/public/mac/appcast.xml");
    const mac = readAppcast(appcast, REPO);
    expect(mac).not.toBeNull();
    expect(mac!.build).toMatch(/^20\d{10}$/);
    expect(mac!.url).toBe(`https://github.com/${REPO}/releases/download/mac-${mac!.build}/Invincible-for-Mac-${mac!.build}.zip`);
    expect(mac!.bytes).toBeGreaterThan(0);
    // Sparkle takes an update only with its EdDSA signature (mac-release.sh signs it with the owner's key): a feed without
    // one fails the build here, never reaching a Mac.
    expect(appcast).toMatch(/sparkle:edSignature="[A-Za-z0-9+/]{86}==/);
    // (Android's first release was android-202611272240, 27 November 2026: since then the record names a release.)
    const android = readAndroid(file("apps/site/public/android/latest.json"), REPO);
    expect(android).not.toBeNull();
    expect(android!.build).toMatch(/^20\d{10}$/);
    expect(android!.url).toBe(`https://github.com/${REPO}/releases/download/android-${android!.build}/Invincible-${android!.build}.apk`);
    expect(android!.minSdk).toBe(readAndroidMinSdk(file("apps/android/app/build.gradle.kts")));
    // Every build is signed with the one release key (apps/android/scripts/make-key.sh), so each installs over the last:
    // a record of another key's fails the build here, never reaching the page.
    expect(android!.certificate).toBe(ANDROID_RELEASE_CERTIFICATE);
  });

  test("the Mac's feed as apps/apple/scripts/mac-release.sh writes it", () => {
    const xml = `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
  <channel>
    <title>Invincible for Mac</title>
    <link>https://invincible.sh</link>
    <item>
      <title>Invincible 0.1.0 (202612011200)</title>
      <pubDate>Tue, 01 Dec 2026 12:00:00 +0000</pubDate>
      <sparkle:version>202612011200</sparkle:version>
      <sparkle:shortVersionString>0.1.0</sparkle:shortVersionString>
      <sparkle:minimumSystemVersion>27.0</sparkle:minimumSystemVersion>
      <enclosure url="https://github.com/${REPO}/releases/download/mac-202612011200/Invincible-for-Mac-202612011200.zip" sparkle:edSignature="FAKE-FOR-TESTS" length="48123456" type="application/octet-stream"/>
    </item>
  </channel>
</rss>`;
    expect(readAppcast(xml, REPO)).toEqual({ version: "0.1.0", build: "202612011200", macOS: "27", url: `https://github.com/${REPO}/releases/download/mac-202612011200/Invincible-for-Mac-202612011200.zip`, bytes: 48123456, date: "2026-12-01T12:00:00.000Z" });
    expect(() => readAppcast(xml.replace(`github.com/${REPO}`, "example.test/elsewhere"), REPO)).toThrow(/outside the repository's releases/);
    expect(() => readAppcast("<html></html>", REPO)).toThrow(/RSS/);
  });

  test("Android's record as apps/android/scripts/publish.sh writes it", () => {
    const record = {
      version: "0.1.0 (202612011200)",
      build: "202612011200",
      url: `https://github.com/${REPO}/releases/download/android-202612011200/Invincible-202612011200.apk`,
      size: 21_500_000,
      sha256: "a".repeat(64),
      certificate: "b".repeat(64),
      minSdk: 29,
      date: "2026-12-01T12:00:00Z",
    };
    expect(readAndroid(JSON.stringify(record), REPO)).toMatchObject({ build: "202612011200", bytes: 21_500_000, minSdk: 29, date: "2026-12-01T12:00:00.000Z" });
    expect(() => readAndroid(JSON.stringify({ ...record, url: "https://example.test/app.apk" }), REPO)).toThrow(/outside/);
    expect(() => readAndroid(JSON.stringify({ ...record, sha256: undefined }), REPO)).toThrow(/sha256/);
    expect(() => readAndroid("[]", REPO)).toThrow(/object/);
  });
});
