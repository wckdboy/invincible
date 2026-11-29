import { LEASE_FILE } from "@invincible/core";

/*
 * An agent's repository, cloned into its VM as the VM is prepared (server.ts, after its lease is written): through the
 * git gateway, on the lease in the VM's HOME, read there, so the token is in no command the node sends. Its header goes
 * to git in git's environment, never on its command line, which anyone in the VM reads in ps (the lead's ask of 29
 * November 2026, measured on Linux: as -c, a second user read the token in git's command line; so, nowhere). The clone
 * then points at the repository's own address (argv 1) and keeps no credential.
 */
export const AGENT_REPOSITORY_CLONE = `import json,os,subprocess,sys
d=json.load(open(os.path.join(os.path.expanduser('~'),'${LEASE_FILE}')))
p='/work/repo'
if os.path.exists(p):
 sys.exit(0 if os.path.isdir(p+'/.git') else 1)
n=int(os.environ.get('GIT_CONFIG_COUNT') or 0)
e={**os.environ,'GIT_CONFIG_COUNT':str(n+1),'GIT_CONFIG_KEY_%d'%n:'http.extraHeader','GIT_CONFIG_VALUE_%d'%n:'Authorization: Bearer '+d['INVINCIBLE_TOKEN']}
r=subprocess.run(['git','clone','--quiet',d['INVINCIBLE_REPO_URL'],p],capture_output=True,env=e)
if r.returncode: print('Repository clone failed through the read-only gateway'); sys.exit(r.returncode)
subprocess.run(['git','-C',p,'remote','set-url','origin',sys.argv[1]],check=True)`;
