import { describe, expect, test } from "bun:test";
import { because, MAY_HAVE, titled } from "./unknown.ts";

describe("a change nobody knows the outcome of", () => {
  const said = "No answer from 127.0.0.1:7777, so it may have gone through. Sending it again won't do it twice.";

  test("is never titled as one that failed: a place's own title gives way, and its words say the rest", () => {
    expect(said).toContain(MAY_HAVE);
    expect(titled("Message wasn't sent", said)).toEqual({ title: "It may have gone through", said: "No answer from 127.0.0.1:7777. Sending it again won't do it twice.", unknown: true });
    expect(titled(undefined, said)).toEqual({ title: undefined, said, unknown: true });
    expect(because("Couldn't save that", said)).toBe(said);
  });

  test("any other failure is said as it was", () => {
    expect(titled("Message wasn't sent", "the room is closed")).toEqual({ title: "Message wasn't sent", said: "the room is closed", unknown: false });
    const el = {};
    expect(titled("Not saved", el)).toEqual({ title: "Not saved", said: el, unknown: false });
    expect(because("Couldn't save that", "the room is closed")).toBe("Couldn't save that: the room is closed");
  });

  // Where a failure is shown, the rule holds: no place says a title over it any other way.
  test("is shown so by what shows a failure: the toasts and the callouts", async () => {
    const source = (name: string) => Bun.file(new URL(name, import.meta.url)).text();
    expect((await source("../ui/toast.ts")).includes("titled(title, options.description)")).toBe(true);
    expect((await source("../ui/controls.ts")).includes("titled(options.title, body)")).toBe(true);
  });
});
