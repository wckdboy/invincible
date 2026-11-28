import { describe, expect, test } from "bun:test";
import { b64u, canonical, newNodeIdentity, sha256B64u, signWebBundle, utf8, verifyWebBundle, WEB_BUNDLE_DOMAIN, type WebBundle, webBundleOf, webBundleSigningInput } from "../src/index.ts";

/*
 * The node's web app as the node signs it (web-bundle.ts; the Mac shell's fourth check of 28 November 2026, M1): each file
 * by its path, its type and its SHA-256, signed by the node's identity key over canonical JSON, and taken only from the
 * node a device pinned.
 */

const node = newNodeIdentity();
const other = newNodeIdentity();
const files = [
  { path: "/", type: "text/html; charset=utf-8", bytes: utf8("<!doctype html><title>your agent</title>") },
  { path: "/app.js", type: "text/javascript; charset=utf-8", bytes: utf8("console.log('the app')") },
  { path: "/fonts/geist-regular.woff2", type: "font/woff2", bytes: new Uint8Array([0, 1, 2, 3, 255]) },
];
/** When the node built it (ms since 1970). */
const BUILT = 1_795_856_400_000;
const signed = signWebBundle(webBundleOf(node.id, files, BUILT), (message) => node.sign(message));
/** A copy to change. */
const copy = (): { bundle: Record<string, unknown> & { files: Record<string, Record<string, unknown>> }; sig: string } => JSON.parse(JSON.stringify(signed));

describe("the node's web app, signed", () => {
  test("each file by its path: its type, its size and its SHA-256 (base64url); and when the node built it", () => {
    const bundle = webBundleOf(node.id, files, BUILT);
    expect(bundle).toEqual({
      v: 1,
      node: node.id,
      built: BUILT,
      files: {
        "/": { type: "text/html; charset=utf-8", sha256: sha256B64u(files[0]!.bytes), size: files[0]!.bytes.length },
        "/app.js": { type: "text/javascript; charset=utf-8", sha256: sha256B64u(files[1]!.bytes), size: files[1]!.bytes.length },
        "/fonts/geist-regular.woff2": { type: "font/woff2", sha256: sha256B64u(files[2]!.bytes), size: 5 },
      },
    });
  });

  test("signed over its label, a line, and its canonical JSON, by the node's identity key", () => {
    expect(new TextDecoder().decode(webBundleSigningInput(signed.bundle))).toBe(`${WEB_BUNDLE_DOMAIN}\n${canonical(signed.bundle)}`);
    expect(WEB_BUNDLE_DOMAIN).toBe("invincible-web/v1");
    expect(signed.sig).toBe(b64u(node.sign(webBundleSigningInput(signed.bundle))));
  });

  test("taken from the node a device pinned, as it signed it", () => {
    expect(verifyWebBundle(signed, node.id)).toEqual(signed.bundle);
  });

  test("never from another node, nor one that says it is the pinned node but can't sign as it", () => {
    expect(verifyWebBundle(signed, other.id)).toBeNull();
    const claimed = signWebBundle(webBundleOf(node.id, files, BUILT), (message) => other.sign(message));
    expect(verifyWebBundle(claimed, node.id)).toBeNull();
    const own = signWebBundle(webBundleOf(other.id, files, BUILT), (message) => other.sign(message));
    expect(verifyWebBundle(own, node.id)).toBeNull();
  });

  test("a byte changed anywhere in what was signed is no bundle", () => {
    const hash = copy();
    hash.bundle.files["/app.js"]!.sha256 = sha256B64u(utf8("console.log('not the app')"));
    expect(verifyWebBundle(hash, node.id)).toBeNull();
    const type = copy();
    type.bundle.files["/app.js"]!.type = "text/html; charset=utf-8";
    expect(verifyWebBundle(type, node.id)).toBeNull();
    const added = copy();
    added.bundle.files["/evil.js"] = { type: "text/javascript; charset=utf-8", sha256: sha256B64u(utf8("evil")), size: 4 };
    expect(verifyWebBundle(added, node.id)).toBeNull();
    const dropped = copy();
    delete dropped.bundle.files["/app.js"];
    expect(verifyWebBundle(dropped, node.id)).toBeNull();
  });

  test("its signature only as its bytes encode it, and only Ed25519's strict one", () => {
    const flipped = copy();
    // The last character's unused bits set: the same signature, written another way.
    const last = flipped.sig.at(-1)!;
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    flipped.sig = flipped.sig.slice(0, -1) + alphabet[alphabet.indexOf(last) + 1];
    expect(verifyWebBundle(flipped, node.id)).toBeNull();
    expect(verifyWebBundle({ ...signed, sig: "" }, node.id)).toBeNull();
    expect(verifyWebBundle({ ...signed, sig: "!!" }, node.id)).toBeNull();
  });

  test("what it doesn't know of is signed too and kept: a later node's field doesn't make it no bundle", () => {
    const later = signWebBundle({ ...webBundleOf(node.id, files, BUILT), at: 1_795_856_400_000 } as ReturnType<typeof webBundleOf>, (message) => node.sign(message));
    expect(verifyWebBundle(later, node.id)?.files["/app.js"]?.sha256).toBe(sha256B64u(files[1]!.bytes));
  });

  test("only a bundle of this version, its files by plain paths, each with a type, a SHA-256 and a size", () => {
    const sign = (bundle: unknown) => signWebBundle(bundle as ReturnType<typeof webBundleOf>, (message) => node.sign(message));
    const base = webBundleOf(node.id, files, BUILT);
    expect(verifyWebBundle(sign({ ...base, v: 2 }), node.id)).toBeNull();
    expect(verifyWebBundle(sign({ ...base, files: { ...base.files, "app.js": base.files["/app.js"] } }), node.id)).toBeNull();
    expect(verifyWebBundle(sign({ ...base, files: { ...base.files, "/../../etc/passwd": base.files["/app.js"] } }), node.id)).toBeNull();
    expect(verifyWebBundle(sign({ ...base, files: { ...base.files, "/a.js": { type: "text/javascript", sha256: "short", size: 1 } } }), node.id)).toBeNull();
    expect(verifyWebBundle(sign({ ...base, files: { ...base.files, "/a.js": { type: "text/javascript", sha256: sha256B64u("a"), size: -1 } } }), node.id)).toBeNull();
    expect(verifyWebBundle(null, node.id)).toBeNull();
    expect(verifyWebBundle({ bundle: base }, node.id)).toBeNull();
  });

  // The fifth check's P2: when the node built it is signed in it, so a device keeps the newest it took from its node and
  // takes nothing built before it (one a squatter kept, said again).
  test("when the node built it is a whole number of milliseconds since 1970, signed with it; a node from before says none", () => {
    expect(verifyWebBundle(signed, node.id)?.built).toBe(BUILT);
    const sign = (bundle: unknown) => signWebBundle(bundle as WebBundle, (message) => node.sign(message));
    for (const built of [1.5, -1, "1795856400000", Number.MAX_SAFE_INTEGER + 1, null]) {
      expect(verifyWebBundle(sign({ ...signed.bundle, built }), node.id), String(built)).toBeNull();
    }
    const { built: _, ...before } = signed.bundle;
    expect(verifyWebBundle(sign(before), node.id)).toEqual(before);
  });
});
