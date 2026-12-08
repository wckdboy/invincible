#!/bin/sh
# invincible.sh no longer installs anything.
#
# `curl -fsSL https://invincible.sh | bash` used to install the first Invincible, a node of its own. Invincible is now
# two projects, Invincible Wrangler and Invincible-Agent, and neither installs from here: https://invincible.sh says
# how to get each. This script changes nothing on this machine; it says so and exits 1, so a script that ran the old
# line stops rather than going on as if it had installed something.
echo "invincible.sh: this one-line installer is retired, and nothing was installed." >&2
echo "Invincible is now Invincible Wrangler and Invincible-Agent: see https://invincible.sh" >&2
exit 1
