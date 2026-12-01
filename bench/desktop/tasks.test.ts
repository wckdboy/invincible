import { expect, test } from "bun:test";
import { runTask } from "./tasks.ts";
import type { BenchVm, Ran } from "./vm.ts";

/*
 * The desktop suite's scripted ways (tasks.ts runTask: naive, settled, careful) count the commands the task's own way
 * gives, each one an agent turn with a model, as their metrics' note says: never the bench's own, its setup, its polls
 * while it waits for what a step brought, or its check of the outcome. (29 November 2026: the same settings run polled
 * Chromium's saved font size 8 times on 416b774 and 3 on main, and the suite's counts moved by one with them.)
 */

const ran = (stdout = "", code = 0): Ran => ({ code, stdout, stderr: "", ms: 1 });

/** The settings task's VM, stood in for: the page's font size select found after `page` polls, its choice saved to Preferences after `save`. */
function settingsVm(page: number, save: number): BenchVm {
  let looked = 0;
  let chosen = false;
  let read = 0;
  return {
    agent: async (command: string) => {
      if (command.includes("oracle.py settings-font")) return ++looked <= page ? ran('{"error":"no font size select on the page in front"}') : ran(JSON.stringify({ x: 915, y: 638, value: chosen ? "20" : "16" }));
      if (command.includes("oracle.py pref")) return ran(JSON.stringify({ value: chosen && ++read > save ? 20 : 16 }));
      if (command.includes("oracle.py font-reset")) chosen = false;
      if (command === "desktop key Down Return") chosen = true;
      return ran("{}");
    },
    raw: async () => ran(),
  } as unknown as BenchVm;
}

/** The editor task's VM, stood in for: its Save As dialog found after `dialog` polls, the file there after `write`. */
function editorVm(dialog: number, write: number): BenchVm {
  let looked = 0;
  let catted = 0;
  return {
    agent: async (command: string) => {
      if (command.includes("oracle.py window 'Save As'")) return ++looked <= dialog ? ran("{}") : ran(JSON.stringify({ x: 640, y: 400 }));
      if (command.includes("oracle.py window")) return ran(JSON.stringify({ x: 959, y: 555, w: 900 }));
      if (command.startsWith("cat ")) return ++catted <= write ? ran("", 1) : ran("Written on the desktop");
      return ran();
    },
    raw: async (argv: string[]) => ran(argv.includes("pids") ? "[]" : ""),
  } as unknown as BenchVm;
}

test("a scripted way counts the task's own commands, the same however long the bench waits for the page or the saved file: never its polls or its checks", async () => {
  // Settings, the naive way: ctrl+l, the address, Return, its one look for the font size select, the click and Down
  // Return. Fast (found and saved at once) and slow (two polls for the page, three for Preferences): six both times.
  // (The four wait beside each other, each on a VM of its own.)
  const [settings, editor] = [
    Promise.all([runTask(settingsVm(0, 0), "settings", "naive", 1), runTask(settingsVm(2, 3), "settings", "naive", 2)]),
    Promise.all([runTask(editorVm(0, 0), "editor", "naive", 1), runTask(editorVm(3, 2), "editor", "naive", 2)]),
  ];
  const [fast, slow] = await settings;
  expect([fast.pass, slow.pass]).toEqual([true, true]);
  expect([fast.commands, slow.commands]).toEqual([6, 6]);
  // The editor, the naive way: its look for the editor, the click, the text, ctrl+s, its look for Save As, the path
  // and Return. The bench's own (whether the editor is there, its start, its reads of the file) are none of them.
  const [quick, late] = await editor;
  expect([quick.pass, late.pass]).toEqual([true, true]);
  expect([quick.commands, late.commands]).toEqual([7, 7]);
}, 30_000);
