/*
 * Where each of a node's calls to Docker ran, in the real-VM suite (handed-real.integration.test.ts). Its wrapper writes,
 * for each call: when it was asked, its kind (by what it says), the container it names (an exec's first word after its
 * options, a run's --name), and, for one it made, the labels it was made with. A call is placed by its container's labels
 * as it was made:
 * - a round of this task's gates (`<label>.gate=1` and `<label>.task=<task>`);
 * - this task's own VM (`<label>.task=<task>`, and no gate);
 * - her VM, by its name;
 * - or another's: another task's round, a container made with neither, or one this log never saw made.
 * Never by whether its making was logged within the task's window (Ultra refused main 6263884a on a placement that said
 * "other", 29 November 2026, and nothing could say which call it was: now each is printed).
 */

/** A call of the node's to Docker, as the wrapper wrote it; `line`, the whole of it, for its printing. */
export interface DockerCall {
  at: number;
  kind: string;
  /** The container it names; "" for a call that names none. */
  target: string;
  /** The labels it made its container with, for a call that made one (`run`); none otherwise. */
  labels: string[];
  line: string;
}

/** The wrapper's lines (when, kind, container, labels and the call's opening words, tab-separated), as calls. */
export function dockerCalls(text: string): DockerCall[] {
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const [at = "", kind = "", target = "", labels = ""] = line.split("\t");
      return { at: Number(at), kind, target: target === "-" ? "" : target, labels: labels === "-" || labels === "" ? [] : labels.split(","), line };
    });
}

export type Place = "round's" | "task's" | "hers" | "other";

/**
 * Where a call ran: by the labels its container was made with, as `made` (every call of the log, whenever it was) says
 * them; `task` the task's id, `her` her VM's name, `label` the labels' prefix (sandbox's LABEL).
 */
export function placer(made: readonly DockerCall[], at: { task: string; her: string; label: string }): (call: DockerCall) => Place {
  const labelsOf = new Map<string, string[]>();
  for (const call of made) if (call.kind.startsWith("run") && call.target) labelsOf.set(call.target, call.labels);
  return (call) => {
    if (call.target !== "" && call.target === at.her) return "hers";
    const labels = labelsOf.get(call.target);
    if (!labels || !labels.includes(`${at.label}.task=${at.task}`)) return "other";
    if (labels.includes(`${at.label}.gate=1`)) return "round's";
    return labels.some((label) => label.startsWith(`${at.label}.gate=`)) ? "other" : "task's";
  };
}
