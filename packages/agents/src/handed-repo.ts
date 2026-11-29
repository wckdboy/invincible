import { randomBytes } from "node:crypto";
import { BUN_LOCK_PY, VM_GATES } from "@invincible/core";
import { heldGit } from "./held-git.ts";

/*
 * Another node's task's repository, a clone of its own (the fifth fabric review's R5-3, by the reviewer's first option):
 * its VM holds nothing of its agent's store, so nothing it writes there is read by the agent's side but its changes.
 *
 * - Its agent's side gives it the task's worktree as it stands, as a commit on the worktree's HEAD (its changes so far,
 *   for a task taken up again), with that commit's history, as a bundle (`handedGive`, in the agent's VM).
 * - Its own VM makes its clone of that bundle at the same place, its HEAD where the work began and its changes so far in
 *   its files, as the agent's (`handedTake`).
 * - After each step it keeps, and as it ends, what changed in its clone since then comes back as one patch
 *   (`handedSend`, in its own VM), which its agent's side keeps as a file of that receive's own (`handedReceive`, named
 *   by a nonce the node gives it and its apply), held to a limit, and then applies with the node's held git
 *   (`handedApply`): to where the work began alone, in an index of its own, so that nothing in the task's worktree is read
 *   or written through, and then the tree that makes, and nothing else, is made the worktree's; what the patch's binary
 *   parts inflate to is held to the limit too. Every step of the agent's side on that worktree runs one at a time
 *   (team-runtime.ts), and each apply prints the tree it made, which is what its review's evidence is read on.
 * - It is applied only once the node has seen all of it come: its sender done, the pipe not cut, and as many bytes kept
 *   as were carried. A side ended by its deadline, or a pipe cut at its cap, ends what the other reads as if the patch
 *   ended there, so a patch cut short at a file's end would otherwise be applied as a smaller one. One that didn't all
 *   come is dropped (`handedDrop`).
 * - What a run cut off left on the agent's side (a receive's file, an index, the give's ref: each removed by its own
 *   script's end, which a deadline's SIGKILL skips) is swept as the task starts again (`handedSweep`).
 *
 * Each pair is joined through the node (HandedVm.receive and send): one side's stdout is the other's input, never kept.
 * Every git of these is the node's held git (held-git.ts), in the task's VM as well as in its agent's.
 */

/** Its agent's side: the task's worktree at `root` as it stands, as a bundle on stdout. Its scratch files go in `keep`. */
const GIVE_SCRIPT = `root, task, keep = sys.argv[1], sys.argv[2], sys.argv[3]
bad = refused(root)
if bad: sys.exit(bad)
os.makedirs(keep, exist_ok=True)
index = os.path.join(keep, task+'.give-index')
def gone(path):
    try:
        os.remove(path)
    except OSError:
        pass
gone(index)
held = {'GIT_INDEX_FILE': index}
head = git(root,'rev-parse','HEAD').stdout.decode().strip()
if not head or git(root,'read-tree',head,env=held).returncode or git(root,'add','-A','.',env=held,timeout=600).returncode:
    gone(index)
    sys.exit('could not read the workspace')
tree = git(root,'write-tree',env=held).stdout.decode().strip()
gone(index)
if not tree: sys.exit('could not read the workspace')
# (By a name of its own, as a checkpoint is: never one git guesses.)
by = {'GIT_AUTHOR_NAME':'Your agent','GIT_AUTHOR_EMAIL':'agent@invincible.invalid','GIT_COMMITTER_NAME':'Your agent','GIT_COMMITTER_EMAIL':'agent@invincible.invalid'}
same = tree == git(root,'rev-parse',head+'^{tree}').stdout.decode().strip()
state = head if same else git(root,'commit-tree',tree,'-p',head,'-m','its workspace as it was given',env=by).stdout.decode().strip()
ref = 'refs/invincible/give/'+task
if not state or git(root,'update-ref',ref,state).returncode: sys.exit('could not give the workspace')
sys.stdout.flush()
try:
    r = subprocess.run(['git','-C',root,*HELD_OFF,'bundle','create','-',ref],stdout=sys.stdout.buffer,stderr=subprocess.PIPE,timeout=900,env=held_env(root))
finally:
    git(root,'update-ref','-d',ref)
if r.returncode: sys.exit('could not give the workspace: '+r.stderr.decode(errors='replace')[-300:])`;

/** Its own VM: its clone at `root` of the bundle on stdin, HEAD at `base`, the state given in its files; its commits by `name`. */
const TAKE_SCRIPT = `root, base, name, email, keep = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]
os.makedirs(keep, exist_ok=True)
bundle = os.path.join(keep, 'given.bundle')
with open(bundle,'wb') as f:
    shutil.copyfileobj(sys.stdin.buffer, f, 1<<20)
os.makedirs(os.path.dirname(root) or '.', exist_ok=True)
if subprocess.run(['git','init','-q',root],capture_output=True,timeout=60,env=GIT_ENV).returncode: sys.exit('could not make its clone')
heads = git(root,'bundle','list-heads',bundle).stdout.decode().split()
if len(heads) < 2 or not re.fullmatch('[0-9a-f]{40}', heads[0]): sys.exit('it was given no workspace')
state = heads[0]
said = lambda r: (r.stderr or r.stdout).decode(errors='replace')[-300:]
# (The bundle it was given is a file here: fetched by the file transport, which the held git allows nothing else.)
for step in (('-c','protocol.file.allow=always','fetch','-q',bundle,heads[1]),('checkout','-q','--detach',state)) + ((('reset','-q','--mixed',base),) if state != base else ()):
    r = git(root,*step,timeout=900)
    if r.returncode: sys.exit('could not make its clone: '+said(r))
git(root,'config','user.name',name)
git(root,'config','user.email',email)
os.remove(bundle)
print(state)`;

/** Its own VM: its changes at `root` since `base`, everything git doesn't ignore, as one patch on stdout. */
const SEND_SCRIPT = `root, base, keep = sys.argv[1], sys.argv[2], sys.argv[3]
bad = refused(root)
if bad: sys.exit(bad)
os.makedirs(keep, exist_ok=True)
index = os.path.join(keep, 'send-index')
def gone():
    try:
        os.remove(index)
    except OSError:
        pass
gone()
held = {'GIT_INDEX_FILE': index}
if git(root,'read-tree',base,env=held).returncode or git(root,'add','-A','.',env=held,timeout=600).returncode:
    gone()
    sys.exit('could not read its workspace')
sys.stdout.flush()
r = subprocess.run(['git','-C',root,*HELD_OFF,'diff','--cached','--binary','--full-index','--no-renames','--no-ext-diff','--no-textconv',base],stdout=sys.stdout.buffer,stderr=subprocess.PIPE,timeout=600,env=held_env(root,held))
gone()
if r.returncode: sys.exit('could not read its changes: '+r.stderr.decode(errors='replace')[-300:])`;

/**
 * Its agent's side: the patch on stdin kept in `keep` as a file of this receive's own, by the node's `nonce`, refused past
 * `limit` bytes; its size printed.
 */
const RECEIVE_SCRIPT = `keep, task, nonce, limit = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4])
if not re.fullmatch('[0-9a-f]{32}', nonce): sys.exit('no such receive')
os.makedirs(keep, exist_ok=True)
path = os.path.join(keep, task+'.'+nonce+'.patch')
def gone():
    try:
        os.remove(path)
    except OSError:
        pass
# (A file of its own each time, by a name only the node and this receive's apply know: the apply reads only what its own
# pipe carried, and whatever an earlier one cut short still writes goes to that one's (the seventh fabric review's R7-3).)
gone()
size = 0
with open(path,'wb') as f:
    while size <= limit:
        chunk = sys.stdin.buffer.read(1<<20)
        if not chunk: break
        size += len(chunk)
        f.write(chunk)
if size > limit:
    gone()
    sys.exit('its changes come to more than %d bytes' % limit)
print(size)`;

/**
 * The binary parts of a task's patch, held to what git apply does with them, before git ever reads the patch (the
 * seventh fabric review's R7-1 and R7-2): `binary_refused(root, base, path, limit)` is None when the patch may go to
 * git, else why not. It reads them as git's own parser does (apply.c's parse_binary_hunk, parse_binary and
 * apply_binary, and patch-delta.c), so that no part git would apply goes unread here.
 *
 * - git apply takes a binary part's content from the agent's object store whenever the store holds the id its index
 *   line names, of any type, and ignores the part's data; and one with no data at all (`Binary files … differ`) is
 *   applied only that way (R7-1). So each part's own data must make the id it names: a literal's as it inflates, a
 *   delta's applied to the file of `base`'s tree it names, which the task's own bundle carried, and a delta from any
 *   other content is refused without that content being read, its size included. Then whatever git reads under the id
 *   is those same bytes: no object of the store the task wasn't given reaches its worktree, and whether the store holds
 *   one changes nothing, so none is an oracle either.
 * - git reads a part's sizes with strtoul (R7-2). So every line that starts `literal` or `delta` and a space is as git
 *   writes it, and is one of a `GIT binary patch` section's, read here as git reads one, or the patch is refused. What
 *   git inflates as it reads them (each hunk's size, both ways) and what a delta makes, with the file this check reads
 *   to make it, is held to `limit` before any of it is inflated, read or built: the check's own memory with it. The
 *   patch, which may be as large as the limit, is read a line at a time.
 * - A copy or a rename takes its content from a file of `base` and carries none of it, so a few KiB of them write that
 *   file as many times as they name it, past any limit (R7-2's kind: 64 copies wrote 2 MiB at a 64 KiB limit). The
 *   clone's send never makes one (`--no-renames`), so a patch with one is refused, however it is spelled (the eighth
 *   review's R8-1: 64 of git's older `rename old`/`new`, or of a `diff --git` naming two files, wrote 5.6 MB at a
 *   1 MiB limit): a `copy` or `rename` header line of any kind, a `diff --git` line whose two names aren't one path, or
 *   a `---` or `+++` in a section's header naming another than its path. A /dev/null there is no file only after a
 *   `new file mode` (for `---`) or a `deleted file mode` (for `+++`) line of the same header: git reads any other as the
 *   file `dev/null` (the ninth review's R9-1: one section renamed the base's file there, and each after it copied it,
 *   946 MB from a 1 MiB patch). And git's own reading of the patch, `git apply --numstat -z`, must name each file it
 *   touches by one name, and that a path a `diff --git` line names: whatever spelling of a copy or a rename git takes
 *   that the lines above don't, it is refused so. A traditional patch, with no `diff --git` line, is no copy: git
 *   patches the file its `+++` names, which must be there, with what it carries.
 */
const BINARY_CHECK = `import base64,hashlib,zlib
def binary_refused(root, base, path, limit):
    spelled = "its changes have a binary part not written as git writes one"
    carried = "its changes name content their binary parts don't carry"
    given = "its changes make a binary part from content the task wasn't given"
    over = 'its changes inflate to more than %d bytes' % limit
    copied = "its changes copy or rename a file, which its clone's send never does"
    method = re.compile(rb'(?:literal|delta)\\s').match
    sized = re.compile(rb'(literal|delta) (0|[1-9][0-9]{0,14})').fullmatch
    held = {}
    def text(line):
        return line[:-1] if line.endswith(b'\\n') else line
    def unquoted(q):
        # (A name git quoted, as git's unquote_c_style reads it: its C escapes and octal bytes; None for any other.)
        out, i = bytearray(), 0
        escaped = {97: 7, 98: 8, 116: 9, 110: 10, 118: 11, 102: 12, 114: 13, 34: 34, 92: 92}
        while i < len(q):
            if q[i] != 92:
                out.append(q[i])
                i += 1
            elif i + 1 < len(q) and q[i+1] in escaped:
                out.append(escaped[q[i+1]])
                i += 2
            elif re.fullmatch(rb'[0-3][0-7][0-7]', q[i+1:i+4]):
                out.append(int(q[i+1:i+4], 8))
                i += 4
            else:
                return None
        return bytes(out)
    def names(rest):
        # (A diff --git line's two names, as git writes them for one file, quoted or not: its a/ and b/ names, else None.)
        q = (len(rest) - (9 if rest.startswith(b'"') else 5)) // 2
        if q <= 0:
            return None
        if rest.startswith(b'"'):
            p = rest[3:3+q]
            return (b'"a/'+p+b'"', b'"b/'+p+b'"') if rest == b'"a/'+p+b'" "b/'+p+b'"' else None
        p = rest[2:2+q]
        return (b'a/'+p, b'b/'+p) if rest == b'a/'+p+b' b/'+p else None
    def blobs():
        # (The blobs of where the work began, by id with their sizes, read once: what the task's own bundle carried.)
        if 'blobs' not in held:
            r = git(root,'ls-tree','-r','-z','-l','--full-tree',base,timeout=600)
            found = {}
            for entry in (r.stdout.split(b'\\0') if not r.returncode else []):
                meta = entry.split(b'\\t',1)[0].split()
                if len(meta) == 4 and meta[1] == b'blob':
                    found[meta[2].decode()] = int(meta[3])
            held['blobs'] = None if r.returncode else found
        return held['blobs']
    def varint(data, at):
        # (A delta's size, as get_delta_hdr_size reads it: None past the delta's end, or past what git's size_t holds.)
        value = shift = 0
        while at < len(data) and shift < 64:
            byte = data[at]
            at += 1
            value |= (byte & 0x7f) << shift
            shift += 7
            if not byte & 0x80:
                return value, at
        return None, at
    def patched(source, delta, at, size):
        # (What a delta makes of its source, as patch-delta.c's patch_delta makes it, each bound checked as it checks it:
        # None where it would fail.)
        out = bytearray(size)
        source = memoryview(source)
        done = 0
        while at < len(delta):
            op = delta[at]
            at += 1
            if op & 0x80:
                offset = length = 0
                for bit, shift in ((1,0),(2,8),(4,16),(8,24)):
                    if op & bit:
                        if at >= len(delta): return None
                        offset |= delta[at] << shift
                        at += 1
                for bit, shift in ((16,0),(32,8),(64,16)):
                    if op & bit:
                        if at >= len(delta): return None
                        length |= delta[at] << shift
                        at += 1
                length = length or 0x10000
                if offset + length > len(source) or length > size - done: return None
                out[done:done+length] = source[offset:offset+length]
                done += length
            elif op:
                if op > size - done or op > len(delta) - at: return None
                out[done:done+op] = delta[at:at+op]
                at += op
                done += op
            else:
                return None
        return out if done == size else None
    def hunk(lines, inflated):
        # (A hunk's data lines to the blank line that ends it, as parse_binary_hunk reads them, and what they inflate to,
        # held to the size it states as inflate_it holds them: None where git would find it corrupt. A reverse hunk is
        # read and counted, never applied, so it isn't inflated.)
        z = zlib.decompressobj() if inflated is not None else None
        out = bytearray()
        for line in lines:
            if line == b'\\n':
                break
            n, c = len(line), line[0]
            length = c - 64 if 65 <= c <= 90 else c - 70 if 97 <= c <= 122 else 0
            room = (n - 2) // 5 * 4
            if n < 7 or (n - 2) % 5 or line[-1] != 10 or not room - 4 < length <= room:
                return None
            try:
                data = base64.b85decode(line[1:-1])[:length]
            except ValueError:
                return None
            if z is not None and not z.eof:
                try:
                    out += z.decompress(data, inflated + 1 - len(out))
                except zlib.error:
                    return None
                if len(out) > inflated:
                    return None
        else:
            return None
        return out if z is None or (z.eof and len(out) == inflated) else None
    with open(path,'rb') as f:
        def read():
            while True:
                line = f.readline(1<<16)
                if not line:
                    return
                # (A line longer than any of a binary part's is kept only as far as its start: it is none of them.)
                rest = line
                while len(rest) == 1<<16 and rest[-1] != 10:
                    rest = f.readline(1<<16)
                yield line
        lines = read()
        total, index = 0, None
        # (The names of the section being read, from its diff --git line, and whether its header is: to its first hunk;
        # whether that header has said its file is new, or deleted; and every path a diff --git line names, as git reads it.)
        section, header, born, dead, paths = None, False, False, False, set()
        line = next(lines, None)
        while line is not None:
            if line.startswith(b'diff --git '):
                section, header, born, dead = names(text(line)[11:]), True, False, False
                if section is None:
                    return copied
                named = unquoted(section[0][3:-1]) if section[0].startswith(b'"') else section[0][2:]
                if named is None:
                    return copied
                paths.add(named)
            elif header and (line.startswith(b'@@ ') or text(line) == b'GIT binary patch'):
                header = False
            elif header and line.startswith(b'new file mode '):
                born = True
            elif header and line.startswith(b'deleted file mode '):
                dead = True
            # (Each name to its first tab, as git reads it: git ends one with a space in it so, and quotes any with a tab. A
            # /dev/null is none only where the header said the file is new, or deleted: else git reads the file dev/null.)
            elif header and line.startswith(b'--- ') and text(line)[4:].split(b'\\t', 1)[0] not in ((section[0], b'/dev/null') if born else (section[0],)):
                return copied
            elif header and line.startswith(b'+++ ') and text(line)[4:].split(b'\\t', 1)[0] not in ((section[1], b'/dev/null') if dead else (section[1],)):
                return copied
            if method(line):
                return spelled
            if line.startswith((b'Binary files ', b'Files ')):
                return carried
            # (A header line: no line of a hunk starts so, its first character being its kind. Any spelling of a copy or a
            # rename: git's older rename old/new among them.)
            if line.startswith((b'copy ', b'rename ')):
                return copied
            if line.startswith(b'index '):
                index = text(line)
            if text(line) != b'GIT binary patch':
                line = next(lines, None)
                continue
            # (A section: its ids from the index line before it, as full as git needs them, then its forward hunk.)
            if 'algo' not in held:
                r = git(root,'rev-parse','--show-object-format')
                held['algo'] = '' if r.returncode else r.stdout.decode(errors='replace').strip()
            algo = held['algo']
            if algo not in ('sha1','sha256'):
                return "could not read its repository's object format"
            hexsz = 40 if algo == 'sha1' else 64
            ids = index and re.fullmatch(rb'index ([0-9a-f]{%d})\\.\\.([0-9a-f]{%d})(?: [0-7]{6})?' % (hexsz, hexsz), index)
            if not ids:
                return 'its changes have a binary part without full ids'
            old, new = ids.group(1).decode(), ids.group(2).decode()
            line = next(lines, None)
            m = line is not None and sized(text(line))
            if not m:
                return spelled
            total += int(m.group(2))
            if total > limit:
                return over
            data = hunk(lines, int(m.group(2)))
            if data is None:
                return spelled
            # (A deletion's result is no content at all. Any other part's is its own data, or what its delta makes of a
            # file of where the work began, and must be the blob it names.)
            if new != '0' * hexsz:
                if m.group(1) == b'delta':
                    have = blobs()
                    if have is None:
                        return 'could not read the files where its work began'
                    if old not in have:
                        return given
                    source, at = varint(data, 0)
                    size, at = varint(data, at) if source is not None else (None, at)
                    if len(data) < 4 or size is None or source != have[old]:
                        return spelled
                    total += source + size
                    if total > limit:
                        return over
                    r = git(root,'cat-file','blob',old,timeout=600)
                    if r.returncode or len(r.stdout) != source:
                        return 'could not read the file its binary part changes'
                    data = patched(r.stdout, data, at, size)
                    if data is None:
                        return spelled
                made = hashlib.new(algo)
                made.update(b'blob %d\\0' % len(data))
                made.update(data)
                if made.hexdigest() != new:
                    return carried
            data = None
            # (Its reverse hunk, if it has one: counted, since git inflates it too.)
            line = next(lines, None)
            if line is not None and method(line):
                m = sized(text(line))
                if not m:
                    return spelled
                total += int(m.group(2))
                if total > limit:
                    return over
                if hunk(lines, None) is None:
                    return spelled
                line = next(lines, None)
    # (Then git's own reading of it, as its apply reads it: each file it touches by one name, a path a diff --git line names.
    # A record of two names is a copy or a rename. The ninth review's R9-1.)
    r = git(root,'apply','--numstat','-z','--binary','--allow-empty',path,timeout=600)
    if r.returncode:
        return "its changes can't be read as git reads them"
    out, at = r.stdout, 0
    while at < len(out):
        end = out.find(b'\\0', at)
        if end < 0:
            return copied
        fields = out[at:end].split(b'\\t', 2)
        at = end + 1
        if len(fields) != 3 or fields[2] == b'' or (section is not None and fields[2] not in paths):
            return copied
    return None
`;

/**
 * Its agent's side: the patch of one receive (`nonce`) kept in `keep`, applied with the node's held git to `base` alone, in
 * an index of its own, and then dropped; the tree that made is then the task's worktree at `root`, and its index, with
 * nothing else in it (what git ignores too). Its size and that tree printed. Refused whole unless it is the `size` bytes
 * the node carried, or past `limit` as its binary parts say they inflate.
 */
const APPLY_SCRIPT = `root, base, keep, task, nonce, size, limit = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5], int(sys.argv[6]), int(sys.argv[7])
if not re.fullmatch('[0-9a-f]{32}', nonce): sys.exit('no such receive')
path = os.path.join(keep, task+'.'+nonce+'.patch')
index = os.path.join(keep, task+'.'+nonce+'.apply-index')
def gone():
    for each in (path, index):
        try:
            os.remove(each)
        except OSError:
            pass
bad = refused(root)
if bad:
    gone()
    sys.exit(bad)
# (All of what the node carried, and nothing else.)
try:
    got = os.path.getsize(path)
except OSError:
    got = -1
if got != size:
    gone()
    sys.exit('its changes came cut short: %d of %d bytes' % (max(got, 0), size))
# (Each binary part carries the content it names, and what they inflate to is held to the limit, as git reads them:
# BINARY_CHECK. A small patch can't copy the store, or fill it, either.)
${BINARY_CHECK}
bad = binary_refused(root, base, path, limit)
if bad:
    gone()
    sys.exit(bad)
said = lambda r: (r.stderr or r.stdout).decode(errors='replace')[-300:]
# (The patch applied to where the work began alone, in an index of this apply's own. git apply --cached reads and writes
# nothing of the worktree, so no file or link there is read or written through: not an earlier run's, nor one another
# apply on the worktree left in it (the seventh fabric review's R7-3), nor one inside an untracked nested repository
# (I-a). git apply --index checks the index alone for a link its paths go through, and would follow one.)
held = {'GIT_INDEX_FILE': index}
r = git(root,'read-tree',base,env=held)
if not r.returncode: r = git(root,'apply','--cached','--binary','--allow-empty','--whitespace=nowarn',path,timeout=600,env=held)
tree = '' if r.returncode else git(root,'write-tree',env=held).stdout.decode().strip()
gone()
if r.returncode or not re.fullmatch('[0-9a-f]{40}|[0-9a-f]{64}', tree): sys.exit('its changes could not be applied: '+(said(r) if r.returncode else 'their tree could not be written'))
# (Then that tree, and nothing else, is the worktree and its index. An earlier run's files are untracked once its changes
# are read, and the tree has them all as the clone has them, kept, changed or gone. read-tree -u replaces a link in the
# way of a path it writes with a folder, and writes nothing through it; clean -ff takes the rest, what git ignores and an
# untracked nested repository among it.)
r = git(root,'read-tree','--reset','-u',tree,timeout=600)
if not r.returncode: r = git(root,'clean','-f','-f','-d','-x','-q',timeout=600)
if r.returncode: sys.exit('its workspace could not be made what its changes are: '+said(r))
print(size, tree)`;

/** Its agent's side: a patch of one receive (`nonce`) that didn't all come, dropped, with its apply's index. */
const DROP_SCRIPT = `keep, task, nonce = sys.argv[1], sys.argv[2], sys.argv[3]
if re.fullmatch('[0-9a-f]{32}', nonce):
    for each in ('.patch', '.apply-index'):
        try:
            os.remove(os.path.join(keep, task+'.'+nonce+each))
        except OSError:
            pass`;

/**
 * Its agent's side: the tree of the task's worktree at `root` as it stands, everything git doesn't ignore, read as its VM's
 * send reads its clone (SEND_SCRIPT): what its changes' read would ship. Its scratch index goes in `keep`.
 */
const TREE_SCRIPT = `root, base, keep, task = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
bad = refused(root)
if bad: sys.exit(bad)
os.makedirs(keep, exist_ok=True)
index = os.path.join(keep, task+'.tree-index')
def gone():
    try:
        os.remove(index)
    except OSError:
        pass
gone()
held = {'GIT_INDEX_FILE': index}
r = git(root,'read-tree',base,env=held)
if not r.returncode: r = git(root,'add','-A','.',env=held,timeout=600)
tree = '' if r.returncode else git(root,'write-tree',env=held).stdout.decode().strip()
gone()
if not re.fullmatch('[0-9a-f]{40}|[0-9a-f]{64}', tree): sys.exit('could not read its workspace')
print(tree)`;

/**
 * Its agent's side, as the task starts again: what a run of it cut off left there (the seventh fabric review's I-d), gone.
 * A receive's patch (up to the limit), an apply's, a give's or a tree's index, each removed by its own script's end, and
 * the give's ref, removed by its finally: a deadline's SIGKILL skips both. Only this task's own: another's may be under
 * way.
 */
const SWEEP_SCRIPT = `root, task, keep = sys.argv[1], sys.argv[2], sys.argv[3]
if os.path.isdir(keep):
    for name in os.listdir(keep):
        if name.startswith(task+'.') and (name.endswith('.patch') or name.endswith('-index')):
            try:
                os.remove(os.path.join(keep, name))
            except OSError:
                pass
bad = refused(root)
if bad: sys.exit(bad)
ref = 'refs/invincible/give/'+task
if git(root,'rev-parse','-q','--verify',ref).returncode == 0 and git(root,'update-ref','-d',ref).returncode:
    sys.exit('its given workspace could not be let go')`;

/*
 * A round of another node's task's gates (the eleventh fabric review's ruling, 28 November 2026) runs in a VM of its own,
 * made for the round from its task's image, with no network and no lease, where nothing of the task's ever runs (sandbox
 * gate.ts). The task's tree goes there once, as the round begins, through the node (HandedVm.round): the task's VM's side
 * of the pipe prints it (ROUND_PACK_SCRIPT, or ROUND_TAR_SCRIPT with no repository), and the round's VM's own user keeps
 * it in a store of its own (ROUND_STORE_SCRIPT), which a gate's user can read and never write. Each gate, each check of
 * the node's on what they judge and, with no repository, its review's evidence then runs on a copy of that store of its
 * own, made by a user of its own that no other of the round's has (ROUND_COPY_SCRIPT; the twelfth re-review's R12-1).
 */

/**
 * In the task's VM: the objects of its clone's tree `tree`, as a pack on stdout (which the round's store hashes as it
 * takes it). Given `base`, where its work began, that commit and its tree too, and none of its history: what is kept of
 * the work is then made in the round's VM from the two (own-task gates, step 3).
 */
const ROUND_PACK_SCRIPT = `root, tree = sys.argv[1], sys.argv[2]
base = sys.argv[3] if len(sys.argv) > 3 else ''
bad = refused(root)
if bad: sys.exit(bad)
if not re.fullmatch('[0-9a-f]{40}|[0-9a-f]{64}', tree) or (base and not re.fullmatch('[0-9a-f]{40}|[0-9a-f]{64}', base)): sys.exit('not a tree')
said = lambda r: (r.stderr.decode(errors='replace').strip().split('\\n') or [''])[-1][:300] or 'no reason given'
names = git(root, 'rev-list', '--objects', '--no-walk', base, tree, timeout=600) if base else git(root, 'rev-list', '--objects', tree, timeout=600)
if names.returncode: sys.exit('its tree could not be read from its clone: ' + said(names))
sys.stdout.flush()
r = subprocess.run(['git', '-C', root, *HELD_OFF, 'pack-objects', '--stdout', '-q'], input=names.stdout, stdout=sys.stdout.buffer, stderr=subprocess.PIPE, timeout=900, env=held_env(root))
if r.returncode: sys.exit('its tree could not be packed: ' + said(r))`;

/**
 * In the task's VM, with no repository: its folder `root` as a tar on stdout, as its VM's user reads it now: its files,
 * folders and links (no FIFO, socket or device). What can't be read is no part left out: the tar fails, and says which
 * file (the ninth fabric review's I-2).
 */
const ROUND_TAR_SCRIPT = `import stat, tarfile
root = sys.argv[1]
if not os.path.isabs(root) or not os.path.isdir(root): sys.exit('its folder is not there')
out = tarfile.open(fileobj=sys.stdout.buffer, mode='w|', format=tarfile.PAX_FORMAT)
def entry(name, st, kind):
    info = tarfile.TarInfo(name)
    info.type, info.mode, info.mtime = kind, stat.S_IMODE(st.st_mode), int(st.st_mtime)
    return info
def add(path, name):
    for item in sorted(os.scandir(path), key=lambda e: e.name):
        p, n = item.path, name + item.name
        try:
            st = os.lstat(p)
            if stat.S_ISLNK(st.st_mode):
                info = entry(n, st, tarfile.SYMTYPE)
                info.linkname = os.readlink(p)
                out.addfile(info)
            elif stat.S_ISDIR(st.st_mode):
                out.addfile(entry(n, st, tarfile.DIRTYPE))
                add(p, n + '/')
            elif stat.S_ISREG(st.st_mode):
                with os.fdopen(os.open(p, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
                    now = os.fstat(f.fileno())
                    if stat.S_ISREG(now.st_mode):
                        info = entry(n, now, tarfile.REGTYPE)
                        info.size = now.st_size
                        out.addfile(info, f)
        except OSError as e:
            sys.exit("its folder couldn't be read: " + n + ": " + (e.strerror or str(e)))
add(root, '')
out.close()
sys.stdout.flush()`;

/**
 * In the round's VM, as its own user (never the gates'): the tree on stdin kept in `store`, made new, which the gates'
 * user can read and never write. In a repository (`tree` given), its pack, each object hashed as it is taken
 * (`index-pack`), and every object of `tree` checked to be there: the store holds that tree, whatever the task's VM did.
 * With none (`tree` ""), its folder's tar, each entry a file, a folder or a link inside it and nothing else (no name out of
 * it, nothing written through a link, no device or set-id bit, and no .git at any level: the twelfth fabric re-review's
 * I-12a), each link then checked to resolve inside it, no folder laid out as a git directory (I-13a), and its tree as git
 * hashes it. It prints that tree. (Python 3.9's, as the Macs that test it have: no tar filter of its own.)
 */
const ROUND_STORE_SCRIPT = `import stat, tarfile
store, base, tree = sys.argv[1], sys.argv[2], sys.argv[3]
hexed = lambda t: re.fullmatch('[0-9a-f]{40}|[0-9a-f]{64}', t)
if not os.path.isabs(store) or (tree and not hexed(tree)) or (base and not (tree and hexed(base))) or os.path.lexists(store): sys.exit('not a store for its gates')
os.mkdir(store, 0o755)
env = {**GIT_ENV, 'GIT_NO_LAZY_FETCH': '1'}
said = lambda r: (r.stderr.decode(errors='replace').strip().split('\\n') or [''])[-1][:300] or 'no reason given'
def ran(*a, extra=None, cwd=None, given=None):
    return subprocess.run(['git', *RUN_OFF, '-c', 'protocol.allow=never', '-c', 'safe.directory=*', *a], stdin=given, capture_output=True, timeout=900, cwd=cwd, env={**env, **(extra or {})})
objects = os.path.join(store, 'git')
if tree:
    r = ran('init', '-q', '--bare', '--template=', '--object-format=' + ('sha256' if len(tree) == 64 else 'sha1'), objects)
    if r.returncode: sys.exit('its store could not be begun: ' + said(r))
    r = ran('--git-dir=' + objects, 'index-pack', '--stdin', given=sys.stdin.buffer)
    if r.returncode: sys.exit('its tree could not be taken: ' + said(r))
    listed = ran('--git-dir=' + objects, 'ls-tree', '-r', '-t', '-z', '--full-tree', tree)
    if listed.returncode: sys.exit('its tree is not all there: ' + said(listed))
    ids = [line.split(b'\\t', 1)[0].split()[2] for line in listed.stdout.split(b'\\0') if line and line.split()[1] != b'commit']
    with open(os.path.join(store, 'names'), 'wb') as f:
        f.write(b'\\n'.join([tree.encode(), *ids]) + b'\\n')
    with open(os.path.join(store, 'names'), 'rb') as f:
        checked = ran('--git-dir=' + objects, 'cat-file', '--batch-check=%(objectname) %(objecttype)', given=f)
    os.remove(os.path.join(store, 'names'))
    if checked.returncode or b' missing' in checked.stdout: sys.exit('its tree is not all there: an object of it is missing')
    # (Where its work began, given too: that commit and all of its tree, for what is kept of the work to be made from.)
    if base:
        kind = ran('--git-dir=' + objects, 'cat-file', '-t', base)
        listed = ran('--git-dir=' + objects, 'ls-tree', '-r', '-t', '-z', '--full-tree', base)
        if kind.stdout.strip() != b'commit' or listed.returncode: sys.exit('where its work began is not all there: ' + said(kind if kind.stdout.strip() != b'commit' else listed))
        ids = [line.split(b'\\t', 1)[0].split()[2] for line in listed.stdout.split(b'\\0') if line and line.split()[1] != b'commit']
        if ids:
            with open(os.path.join(store, 'names'), 'wb') as f:
                f.write(b'\\n'.join(ids) + b'\\n')
            with open(os.path.join(store, 'names'), 'rb') as f:
                checked = ran('--git-dir=' + objects, 'cat-file', '--batch-check=%(objectname) %(objecttype)', given=f)
            os.remove(os.path.join(store, 'names'))
            if checked.returncode or b' missing' in checked.stdout: sys.exit('where its work began is not all there: an object of it is missing')
else:
    folder = os.path.join(store, 'tree')
    os.mkdir(folder, 0o755)
    top = os.path.realpath(folder)
    within = lambda p: os.path.realpath(p) == top or os.path.realpath(p).startswith(top + os.sep)
    links = []
    try:
        with tarfile.open(fileobj=sys.stdin.buffer, mode='r|') as given:
            for m in given:
                parts = m.name.split('/')
                path = os.path.join(folder, *parts)
                if m.name.startswith('/') or any(p in ('', '.', '..') for p in parts) or os.path.lexists(path) or not os.path.isdir(os.path.dirname(path)) or not within(os.path.dirname(path)):
                    sys.exit('its folder could not be taken: ' + m.name[:200] + ' is no new name inside it')
                # (A .git, a folder or a file: git would hash the folder without it, and a gate's git would obey its config.)
                if any(p.lower() == '.git' for p in parts):
                    sys.exit('its folder could not be taken: ' + m.name[:200] + " is a .git, which a folder's gates never take")
                if m.isdir():
                    os.mkdir(path, 0o755)
                elif m.isreg():
                    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), 'wb') as out:
                        shutil.copyfileobj(given.extractfile(m), out, 1 << 20)
                    os.chmod(path, 0o755 if m.mode & 0o100 else 0o644)
                elif m.issym():
                    os.symlink(m.linkname, path)
                    links.append((m.name, m.linkname))
                else:
                    sys.exit('its folder could not be taken: ' + m.name[:200] + ' is no file, folder or link')
    except (tarfile.TarError, OSError, ValueError) as e:
        sys.exit('its folder could not be taken: ' + str(e)[:300])
    # (Each link where it points once all of them are there: a later one can't make an earlier one point out.)
    for name, to in links:
        if os.path.isabs(to) or not within(os.path.join(folder, *name.split('/'))):
            sys.exit('its tree has a link out of it, ' + name + ' -> ' + to + ': its gates run on the tree alone')
    # (Nor a folder laid out as a git directory, at any level: a gate's git would take it for a repository, and obey its
    # config. The thirteenth fabric re-review's I-13a.)
    for here, dirs, files in os.walk(folder):
        if {'head', 'objects', 'refs'} <= {n.lower() for n in dirs + files}:
            rel = os.path.relpath(here, folder)
            sys.exit('its folder could not be taken: ' + ('its top' if rel == '.' else rel[:200]) + " is laid out as a git directory (HEAD, objects and refs), which a folder's gates never take")
    hashed = {'GIT_DIR': objects, 'GIT_INDEX_FILE': os.path.join(store, 'index'), 'GIT_WORK_TREE': folder}
    r = ran('init', '-q', '--bare', '--template=', objects)
    if not r.returncode: r = ran('-c', 'core.bare=false', 'add', '-A', '--force', '.', extra=hashed, cwd=folder)
    tree = '' if r.returncode else ran('-c', 'core.bare=false', 'write-tree', extra=hashed).stdout.decode().strip()
    if not hexed(tree): sys.exit('its folder could not be read: ' + (said(r) if r.returncode else 'no tree of it'))
# (For a gate's user to read and never to write: folders and files of this user's alone.)
for here, dirs, files in os.walk(store):
    os.chmod(here, 0o755)
    for name in files:
        p = os.path.join(here, name)
        if not os.path.islink(p): os.chmod(p, stat.S_IMODE(os.lstat(p).st_mode) & 0o755 | 0o444)
print(tree)`;

/**
 * In the round's VM, as a gate's own user, one no other gate of the round has (the twelfth fabric re-review's R12-1): a
 * copy of the round's store at `on`, a folder of its own (0700) in the gates' sticky one (VM_GATES), for one gate, check
 * or evidence of the node's, with a HOME and a temporary folder of its own beside it. No other gate's user can list,
 * write or move it, nor trace or signal what runs there, so nothing one gate (whose command may run the task's code)
 * leaves reaches the next.
 *
 * - In a repository ("repo"): its index the tree `tree`, checked out from the store's objects (read through an alternate
 *   of its own, which a gate's user can't write), and HEAD a commit of it with no history; or, given `head`, that commit
 *   of the store's, where the work began, so that its review's evidence (`git status`, `git diff <base>`) says what the
 *   work changed (own-task gates, step 3).
 * - With none ("folder"): the store's folder, copied.
 * - A link that points out of the tree (an absolute one, one up past its top, or one that resolves out of it through
 *   others, `x -> .` and `l -> x/x/x/../..`) is refused: the gates run on the tree alone.
 *
 * It prints how many files the copy holds, their bytes, and the tree.
 */
const ROUND_COPY_SCRIPT = `import stat
store, head, tree, on, kind = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]
if not re.fullmatch('[0-9a-f]{32}', os.path.basename(on)) or not os.path.isabs(on) or not os.path.isabs(store) or not re.fullmatch('[0-9a-f]{40}|[0-9a-f]{64}', tree) or kind not in ('repo', 'folder') or (head and (kind != 'repo' or not re.fullmatch('[0-9a-f]{40}|[0-9a-f]{64}', head))):
    sys.exit('not a copy for its gates')
os.umask(0o077)
os.mkdir(on, 0o700)
for sub in ('home', 'tmp', 'tree'):
    os.mkdir(os.path.join(on, sub), 0o700)
copy = os.path.join(on, 'tree')
env = {'PATH': os.environ.get('PATH', '/usr/bin:/bin'), 'HOME': os.path.join(on, 'home'), 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': os.devnull, 'GIT_ATTR_NOSYSTEM': '1', 'GIT_TERMINAL_PROMPT': '0', 'GIT_NO_LAZY_FETCH': '1', 'GIT_LFS_SKIP_SMUDGE': '1', 'LC_ALL': 'C'}
off = RUN_OFF + ['-c', 'protocol.allow=never', '-c', 'safe.directory=*']
said = lambda r: (r.stderr.decode(errors='replace').strip().split('\\n') or [''])[-1][:300] or 'no reason given'
def ran(*a, extra=None):
    return subprocess.run(['git', *off, *a], capture_output=True, timeout=600, env={**env, **(extra or {})})
if kind == 'repo':
    r = ran('init', '-q', '--template=', '--object-format=' + ('sha256' if len(tree) == 64 else 'sha1'), '-b', 'main', copy)
    if r.returncode: sys.exit('its copy could not be begun: ' + said(r))
    with open(os.path.join(copy, '.git', 'objects', 'info', 'alternates'), 'w') as f:
        f.write(os.path.join(store, 'git', 'objects') + '\\n')
    r = ran('-C', copy, 'read-tree', tree)
    if not r.returncode: r = ran('-C', copy, 'checkout-index', '-a', '-f')
    if r.returncode: sys.exit('its tree could not be checked out: ' + said(r))
    if head:
        # (Where the work began, of the store's: its evidence then says what the work changed.)
        r = ran('-C', copy, 'cat-file', '-t', head)
        if r.returncode or r.stdout.strip() != b'commit': sys.exit('its copy could not be given a HEAD: where its work began is no commit of its store')
        r = ran('-C', copy, 'update-ref', 'HEAD', head)
    else:
        ident = {'GIT_AUTHOR_NAME': 'Invincible', 'GIT_AUTHOR_EMAIL': 'gates@invincible.invalid', 'GIT_COMMITTER_NAME': 'Invincible', 'GIT_COMMITTER_EMAIL': 'gates@invincible.invalid', 'GIT_AUTHOR_DATE': '@0 +0000', 'GIT_COMMITTER_DATE': '@0 +0000'}
        r = ran('-C', copy, 'commit-tree', tree, '-m', 'The tree its gates run on', extra=ident)
        commit = r.stdout.decode().strip()
        if not r.returncode: r = ran('-C', copy, 'update-ref', 'HEAD', commit)
    if r.returncode: sys.exit('its copy could not be given a HEAD: ' + said(r))
else:
    def copied(src, dst):
        for entry in os.scandir(src):
            s, d = entry.path, os.path.join(dst, entry.name)
            try:
                st = os.lstat(s)
                if stat.S_ISLNK(st.st_mode):
                    os.symlink(os.readlink(s), d)
                elif stat.S_ISDIR(st.st_mode):
                    os.mkdir(d, 0o700)
                    copied(s, d)
                    os.chmod(d, stat.S_IMODE(st.st_mode) | 0o700)
                elif stat.S_ISREG(st.st_mode):
                    shutil.copyfile(s, d, follow_symlinks=False)
                    os.chmod(d, stat.S_IMODE(st.st_mode) | 0o600)
            except OSError as e:
                sys.exit("its folder couldn't be copied: " + os.path.relpath(s, os.path.join(store, 'tree')) + ": " + (e.strerror or str(e)))
    copied(os.path.join(store, 'tree'), copy)
files = size = 0
top = os.path.realpath(copy)
for here, dirs, names in os.walk(copy):
    if here == copy and kind == 'repo' and '.git' in dirs: dirs.remove('.git')
    for name in dirs + names:
        path = os.path.join(here, name)
        if os.path.islink(path):
            to, rel, real = os.readlink(path), os.path.relpath(path, copy), os.path.realpath(path)
            if os.path.isabs(to) or os.path.normpath(os.path.join(os.path.dirname(rel), to)).split(os.sep)[0] == '..' or not (real == top or real.startswith(top + os.sep)):
                sys.exit('its tree has a link out of it, ' + rel + ' -> ' + to + ': its gates run on the tree alone')
        elif name in names:
            files += 1
            size += os.lstat(path).st_size
print(files, size, tree)`;

/*
 * What is kept of a task's work, made in its round's VM (own-task gates, step 3: the review of own-gates-2's OG2-1):
 * after the round's last gate, check or evidence, and the count after it that found nothing of their users alive, the
 * round's VM's own user, the node's, makes the task's patch and its shipment from the round's store alone: where its work
 * began and the tree its gates judged, never a worktree, which a process of the task's could still be writing. A fresh
 * copy then checks that the patch, applied to where the work began, makes that tree. What is kept is then that folder.
 */

/**
 * The folder a round's keeping and its check each make their own in (HANDED_ROUND_KEPT): made by the round VM's own user
 * if it isn't there yet, as in a round's VM until something is kept, and refused where it is there and isn't that user's
 * alone (a link, another's, or one others may write), so nothing of a gate's user's making holds what is kept.
 */
const ROUND_KEPT_FOLDER = `def own_folder(p):
    try:
        os.mkdir(p, 0o755)
    except FileExistsError:
        pass
    st = os.lstat(p)
    if (st.st_mode & 0o170000) != 0o040000 or st.st_uid != os.getuid() or st.st_mode & 0o022:
        sys.exit('its round keeps nothing in ' + p + ', which is not its own')`;

/**
 * In the round's VM, as its own user: from the store, the patch from `base` to `tree` (`changes.patch`) and the
 * shipment of `tree` (`ship/`: its manifest and its files, as ship.ts SHIPMENT_SCRIPT makes them from a worktree, its
 * remote the agent's repository as the node names it), in `out`, a new folder. A path the tree names that no checkout
 * makes ("", ".", "..", .git, or an absolute one) is refused, and nothing is shipped. It prints how many files are
 * shipped.
 */
const ROUND_CHANGES_SCRIPT = `store, base, tree, out, remote = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]
hexed = lambda t: re.fullmatch('[0-9a-f]{40}|[0-9a-f]{64}', t)
if not os.path.isabs(store) or not hexed(base) or not hexed(tree) or not os.path.isabs(out) or os.path.lexists(out) or not remote: sys.exit('not a keeping of its work')
objects = os.path.join(store, 'git')
env = {**GIT_ENV, 'GIT_NO_LAZY_FETCH': '1'}
said = lambda r: (r.stderr.decode(errors='replace').strip().split('\\n') or [''])[-1][:300] or 'no reason given'
def ran(*a, into=None):
    return subprocess.run(['git', *RUN_OFF, '-c', 'protocol.allow=never', '--git-dir=' + objects, *a], stdout=into or subprocess.PIPE, stderr=subprocess.PIPE, timeout=900, env=env)
os.umask(0o022)
${ROUND_KEPT_FOLDER}
own_folder(os.path.dirname(out))
os.mkdir(out, 0o755)
with open(os.path.join(out, 'changes.patch'), 'wb') as f:
    r = ran('diff', '--binary', '--no-ext-diff', '--no-textconv', '--no-renames', base, tree, into=f)
if r.returncode: sys.exit('its patch could not be made: ' + said(r))
listed = ran('diff', '--name-status', '--no-renames', '-z', base, tree)
modes = ran('ls-tree', '-r', '-z', '--full-tree', tree)
if listed.returncode or modes.returncode: sys.exit('what it changed could not be read: ' + said(listed if listed.returncode else modes))
try:
    names = listed.stdout.decode().split('\\0')[:-1]
    mode = {line.split('\\t', 1)[1]: line.split(' ', 1)[0] for line in modes.stdout.decode().split('\\0') if line}
except UnicodeDecodeError:
    sys.exit('its tree names a path that is not UTF-8, which nothing ships')
files = []
for status, path in zip(names[0::2], names[1::2]):
    parts = path.split('/')
    if not path or path.startswith('/') or any(p in ('', '.', '..') or p.lower() == '.git' for p in parts):
        sys.exit('its tree names a path no checkout makes, ' + path[:200] + ': nothing is kept of it')
    if status == 'D':
        files.append({'path': path, 'deleted': True})
        continue
    if mode.get(path) not in ('100644', '100755'):
        continue
    blob = ran('cat-file', 'blob', tree + ':' + path)
    if blob.returncode: sys.exit('its tree is not all there: ' + said(blob))
    target = os.path.join(out, 'ship', 'files', *parts)
    os.makedirs(os.path.dirname(target), exist_ok=True)
    with open(target, 'wb') as f:
        f.write(blob.stdout)
    files.append({'path': path, 'mode': mode[path]})
if files:
    os.makedirs(os.path.join(out, 'ship'), exist_ok=True)
    with open(os.path.join(out, 'ship', 'manifest.json'), 'w') as f:
        json.dump({'v': 1, 'base': base, 'remote': remote, 'files': files}, f, indent=1)
print(len(files))`;

/**
 * In the round's VM, as its own user, in `at`, a new folder: a repository of its own that reads the store's objects (an
 * alternate), where the patch `patch` is applied to where the work began (`base`, in its index alone), and the tree that
 * makes is the tree its gates judged (`tree`), or it says which tree it made instead. An empty patch (work that changed
 * nothing) is applied as nothing: it passes where `base`'s own tree is `tree`. It prints `ok <tree>`.
 */
const ROUND_CHECK_SCRIPT = `store, base, tree, patch, at = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]
hexed = lambda t: re.fullmatch('[0-9a-f]{40}|[0-9a-f]{64}', t)
if not os.path.isabs(store) or not hexed(base) or not hexed(tree) or not os.path.isabs(patch) or not os.path.isabs(at) or os.path.lexists(at): sys.exit('not a check of its patch')
os.umask(0o022)
${ROUND_KEPT_FOLDER}
own_folder(os.path.dirname(at))
os.umask(0o077)
os.mkdir(at, 0o700)
repo = os.path.join(at, 'check')
env = {'PATH': os.environ.get('PATH', '/usr/bin:/bin'), 'HOME': at, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': os.devnull, 'GIT_ATTR_NOSYSTEM': '1', 'GIT_TERMINAL_PROMPT': '0', 'GIT_NO_LAZY_FETCH': '1', 'LC_ALL': 'C'}
said = lambda r: (r.stderr.decode(errors='replace').strip().split('\\n') or [''])[-1][:300] or 'no reason given'
def ran(*a):
    return subprocess.run(['git', *RUN_OFF, '-c', 'protocol.allow=never', '-c', 'safe.directory=*', *a], capture_output=True, timeout=600, env=env)
r = ran('init', '-q', '--template=', '--object-format=' + ('sha256' if len(tree) == 64 else 'sha1'), repo)
if r.returncode: sys.exit('its check could not be begun: ' + said(r))
with open(os.path.join(repo, '.git', 'objects', 'info', 'alternates'), 'w') as f:
    f.write(os.path.join(store, 'git', 'objects') + '\\n')
r = ran('-C', repo, 'read-tree', base)
# (An empty patch, of work that changed nothing, is applied as nothing, which git refuses to do: where the work began must
# then be the tree its gates judged. OG3-2.)
if not r.returncode and os.path.getsize(patch): r = ran('-C', repo, 'apply', '--cached', '--binary', '--whitespace=nowarn', patch)
if r.returncode: sys.exit('its patch does not apply to where its work began: ' + said(r))
made = ran('-C', repo, 'write-tree')
got = made.stdout.decode().strip()
if made.returncode or got != tree: sys.exit("its patch doesn't make the tree its gates judged: it makes " + (got or 'no tree'))
# What ships of it, beside its patch (ship/, as ROUND_CHANGES_SCRIPT makes it), applied to where its work began: a
# shipment carries files and deletions alone, never a link, a gitlink or a file turned into a link, so where it doesn't
# make that tree what it leaves out is said, a line after (OG3-5, the review of own-gates-3).
ship = os.path.join(os.path.dirname(patch), 'ship')
r = ran('-C', repo, 'read-tree', base)
if r.returncode: sys.exit('its shipment could not be checked: ' + said(r))
try:
    with open(os.path.join(ship, 'manifest.json'), 'rb') as f:
        files = json.load(f)['files']
except FileNotFoundError:
    files = []
for entry in files:
    path = entry.get('path') or ''
    parts = path.split('/')
    if path.startswith('/') or any(p in ('', '.', '..') or p.lower() == '.git' for p in parts):
        sys.exit('its shipment names a path no checkout makes')
    if entry.get('deleted'):
        r = ran('-C', repo, 'update-index', '--force-remove', '--', path)
    elif entry.get('mode') not in ('100644', '100755'):
        sys.exit('its shipment names a mode it never carries')
    else:
        blob = ran('-C', repo, 'hash-object', '-w', '--', os.path.join(ship, 'files', *parts))
        if blob.returncode: sys.exit('its shipment is not all there: ' + said(blob))
        r = ran('-C', repo, 'update-index', '--add', '--replace', '--cacheinfo', entry['mode'] + ',' + blob.stdout.decode().strip() + ',' + path)
    if r.returncode: sys.exit('its shipment could not be applied to where its work began: ' + said(r))
made = ran('-C', repo, 'write-tree')
shipped = made.stdout.decode().strip()
if made.returncode or not shipped: sys.exit('its shipment could not be applied to where its work began: ' + said(made))
print('ok', tree)
if shipped != tree:
    raw = ran('-C', repo, 'diff-tree', '-r', '-z', '--no-renames', shipped, tree)
    if raw.returncode: sys.exit('what its shipment leaves out could not be read: ' + said(raw))
    fields = raw.stdout.decode(errors='replace').split('\\0')
    left = []
    for meta, path in zip(fields[0::2], fields[1::2]):
        modes = meta.lstrip(':').split(' ')
        was, now = (modes[0], modes[1]) if len(modes) > 1 else ('', '')
        if now == '120000': left.append(path + (' (a file turned into a link)' if was in ('100644', '100755') else ' (a link)'))
        elif now == '160000': left.append(path + ' (a gitlink)')
        else: left.append(path)
    print('short', '; '.join(left[:5]) + ('; and %d more' % (len(left) - 5) if len(left) > 5 else ''))`;

/** Where a round's VM keeps what is made of a task's work, and its checks (own-task gates, step 3): its own /work. */
export const HANDED_ROUND_KEPT = "/work/kept";
/** In the round's VM, as its own user: the task's patch and shipment, from the store, into `out` (ROUND_CHANGES_SCRIPT). */
export const handedRoundChanges = (base: string, tree: string, out: string, remote: string, store = HANDED_ROUND_STORE, kept = HANDED_ROUND_KEPT): string => {
  if (!TREE_ID.test(base) || !TREE_ID.test(tree) || !out.startsWith(`${kept}/`) || !/^[0-9a-f]{32}$/.test(out.slice(kept.length + 1))) throw new Error("not a keeping of its work");
  return heldGit(ROUND_CHANGES_SCRIPT, store, base, tree, out, remote);
};
/** In the round's VM, as its own user: that the patch `patch` applied to `base` makes `tree`, in a fresh copy at `at` (ROUND_CHECK_SCRIPT). */
export const handedRoundCheck = (base: string, tree: string, patch: string, at: string, store = HANDED_ROUND_STORE, kept = HANDED_ROUND_KEPT): string => {
  if (!TREE_ID.test(base) || !TREE_ID.test(tree) || !at.startsWith(`${kept}/`) || !/^[0-9a-f]{32}$/.test(at.slice(kept.length + 1))) throw new Error("not a check of its patch");
  return heldGit(ROUND_CHECK_SCRIPT, store, base, tree, patch, at);
};

/** Where each side keeps its scratch files: under the agent's /work/.agent, and the task VM's own. */
export const HANDED_KEEP = "/work/.agent/handed";

export const handedGive = (root: string, task: string, keep = HANDED_KEEP): string => heldGit(GIVE_SCRIPT, root, task, keep);
export const handedTake = (root: string, base: string, name: string, email: string, keep = HANDED_KEEP): string => heldGit(TAKE_SCRIPT, root, base, name, email, keep);
export const handedSend = (root: string, base: string, keep = HANDED_KEEP): string => heldGit(SEND_SCRIPT, root, base, keep);
/** A receive's own name, which its apply (or its drop) is given too: 128 random bits, as hex. */
export const handedNonce = (): string => randomBytes(16).toString("hex");
export const handedReceive = (task: string, nonce: string, limit: number, keep = HANDED_KEEP): string => heldGit(RECEIVE_SCRIPT, keep, task, nonce, String(limit));
export const handedApply = (root: string, base: string, task: string, nonce: string, size: number, limit: number, keep = HANDED_KEEP): string => heldGit(APPLY_SCRIPT, root, base, keep, task, nonce, String(size), String(limit));
export const handedDrop = (task: string, nonce: string, keep = HANDED_KEEP): string => heldGit(DROP_SCRIPT, keep, task, nonce);
export const handedTree = (root: string, base: string, task: string, keep = HANDED_KEEP): string => heldGit(TREE_SCRIPT, root, base, keep, task);
export const handedSweep = (root: string, task: string, keep = HANDED_KEEP): string => heldGit(SWEEP_SCRIPT, root, task, keep);
/**
 * In the task's VM, as a round of its gates begins: what the node's install cache is filled from (sandbox
 * install-cache.ts), and nothing else of the tree: its bun.lock alone, as the tree `tree` holds it (with no repository,
 * `tree` "": its folder's, never through a link), a gzipped tar, as base64 on stdout. Nothing at all when the tree has
 * none. The filler checks it itself, and fills from its packages alone (the twelfth fabric re-review's R12-2): no
 * package.json of the tree's reaches it, so no catalog, override or workspace of one does. This only takes it out of the
 * tree, and says early what can't be read.
 */
const ROUND_MANIFESTS_SCRIPT = `import base64, io, stat, tarfile
${BUN_LOCK_PY}
root, tree = sys.argv[1], sys.argv[2]
LIMIT = 16 << 20
if tree:
    bad = refused(root)
    if bad: sys.exit(bad)
def blob(path):
    if tree:
        r = git(root, 'cat-file', 'blob', tree + ':' + path, timeout=120)
        return r.stdout if r.returncode == 0 else None
    try:
        fd = os.open(os.path.join(root, path), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None
    with os.fdopen(fd, 'rb') as f:
        return f.read(LIMIT + 1) if stat.S_ISREG(os.fstat(f.fileno()).st_mode) else None
lock = blob('bun.lock')
if lock is None: sys.exit(0)
if len(lock) > LIMIT: sys.exit('its bun.lock is too big to fill from')
try:
    strict(lock.decode('utf-8'), 'its bun.lock')
except (Unread, UnicodeDecodeError) as e:
    sys.exit(str(e)[:300] + ', so nothing is filled')
packed = io.BytesIO()
with tarfile.open(fileobj=packed, mode='w:gz', format=tarfile.PAX_FORMAT) as out:
    info = tarfile.TarInfo('bun.lock')
    info.size, info.mode = len(lock), 0o644
    out.addfile(info, io.BytesIO(lock))
sys.stdout.write(base64.b64encode(packed.getvalue()).decode())`;

/** Where a round's VM keeps the tree its gates run on (ROUND_STORE_SCRIPT): its own /work, its own user's. */
export const HANDED_ROUND_STORE = "/work/round";
const TREE_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
/**
 * The task's side of a round's pipe: its clone's tree `tree` as a pack, with where its work began (`base`) when given;
 * or, with no repository (`tree` ""), its folder as a tar.
 */
export const handedRoundTake = (root: string, tree: string, base = ""): string => {
  if ((tree !== "" && !TREE_ID.test(tree)) || (base !== "" && (tree === "" || !TREE_ID.test(base)))) throw new Error("not a tree");
  return tree ? heldGit(ROUND_PACK_SCRIPT, root, tree, ...(base ? [base] : [])) : heldGit(ROUND_TAR_SCRIPT, root);
};
/** What the node's install cache is filled from, its bun.lock, read in the task's VM (`tree`, its clone's; "" for its folder). */
export const handedManifests = (root: string, tree: string): string => {
  if (tree !== "" && !TREE_ID.test(tree)) throw new Error("not a tree");
  return heldGit(ROUND_MANIFESTS_SCRIPT, root, tree);
};
/**
 * The round's VM's side: what the task's side printed, kept in its store (`tree`, the pack's; "" for a folder's tar).
 * `base`, where the work began, given with a tree: that commit is held there too (own-task gates, step 3).
 */
export const handedRoundStore = (tree: string, store = HANDED_ROUND_STORE, base = ""): string => {
  if ((tree !== "" && !TREE_ID.test(tree)) || (base !== "" && (tree === "" || !TREE_ID.test(base)))) throw new Error("not a tree");
  return heldGit(ROUND_STORE_SCRIPT, store, base, tree);
};
/**
 * A gate's copy of the round's tree (ROUND_COPY_SCRIPT), run as the gates' own user: at `on`, a folder of `gates`
 * (VM_GATES) named by a nonce of the node's. `tree`, the round's tree; `kind`, whether it is a repository's.
 */
export const handedCopy = (tree: string, on: string, kind: "repo" | "folder", store = HANDED_ROUND_STORE, gates: string = VM_GATES, head = ""): string => {
  if (!on.startsWith(`${gates}/`) || !/^[0-9a-f]{32}$/.test(on.slice(gates.length + 1)) || !TREE_ID.test(tree) || (head !== "" && (kind !== "repo" || !TREE_ID.test(head)))) throw new Error("not a copy for its gates");
  return heldGit(ROUND_COPY_SCRIPT, store, head, tree, on, kind);
};

/**
 * Its agent's side, as the node starts: the tasks whose cut-off runs left something there (the seventh fabric review's
 * I-d), by id, one a line. In `keep`: a receive's patch or its apply's index, a give's or a tree's index, the patch of
 * before, each named as SWEEP_SCRIPT takes it (the task's id and a dot first, `.patch` or `-index` last); a handed
 * helper's list (`.jsonl`) is endLeftovers'. In the repository at `root`, once it is there: a give's ref. Only names that
 * can be a task's id are printed, and the node checks each again.
 */
const LEFT_SCRIPT = `root, keep = sys.argv[1], sys.argv[2]
found = set()
if os.path.isdir(keep):
    for name in os.listdir(keep):
        if '.' in name and (name.endswith('.patch') or name.endswith('-index')):
            found.add(name.split('.',1)[0])
if os.path.isdir(root):
    bad = refused(root)
    if bad: sys.exit(bad)
    r = git(root,'for-each-ref','--format=%(refname)','refs/invincible/give/')
    if r.returncode: sys.exit('its gives could not be listed: '+(r.stderr or r.stdout).decode(errors='replace')[-300:])
    for ref in r.stdout.decode(errors='replace').splitlines():
        if ref.startswith('refs/invincible/give/'): found.add(ref[len('refs/invincible/give/'):])
for task in sorted(found):
    if re.fullmatch('[A-Za-z0-9_-]{1,80}', task): print(task)`;

/** The task-id rule of handed-process.ts (its TASK_ID): every id an agent's VM lists here is checked against it. */
const HANDED_TASK_ID = /^[A-Za-z0-9_-]{1,80}$/;

/**
 * Sweeps, in one agent's VM as the node starts, what runs of tasks other nodes handed over cut off left on its side (the
 * seventh fabric review's I-d). Each task's start sweeps its own (handedSweep), so a task that never runs again would
 * keep them, a receive's patch of up to the limit among them, for as long as the VM lasts. Every task that left any is
 * listed (LEFT_SCRIPT), its id checked first; each that `sweepable` says can't be running (it has ended, or the node
 * doesn't know it) is swept by handedSweep, which takes that task's own and nothing of any other's. `exec`: a command in
 * that VM that a pause of its agent doesn't refuse. A listing that fails throws, saying why.
 */
export async function sweepLeftovers(exec: (command: string, timeout: number) => Promise<{ exitCode: number; stdout: string; stderr?: string }>, sweepable: (task: string) => boolean, root = "/work/repo", keep = HANDED_KEEP): Promise<{ swept: string[]; failed: string[] }> {
  const listed = await exec(heldGit(LEFT_SCRIPT, root, keep), 60);
  if (listed.exitCode !== 0) throw new Error((listed.stderr || listed.stdout).trim().slice(-300) || "its listing failed");
  const swept: string[] = [];
  const failed: string[] = [];
  for (const task of new Set(listed.stdout.split("\n").map((line) => line.trim()))) {
    // (Asked just before its own sweep, not once for all: a task stopped here may be resumed meanwhile.)
    if (!HANDED_TASK_ID.test(task) || !sweepable(task)) continue;
    ((await exec(handedSweep(root, task, keep), 60)).exitCode === 0 ? swept : failed).push(task);
  }
  return { swept, failed };
}
