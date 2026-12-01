# Adding an MCP server from the Registry

1. **Where it runs.** A hosted server runs where it is. A package (npm, PyPI, an image) runs in a sandbox of its own, on a Linux node with Docker and the workshop image (`invincible sandbox build`). A Mac's node says it can't run one.
2. **Find it.** Web: Connectors, **Add a connector**, its name. A terminal on a node: `invincible connector search <words>`. Each result says who publishes it, as the registry checked, and how it runs.
3. **Ask for it.** Web: **Connect** a hosted one, **Review** a package. Terminal: the line the search prints, such as `invincible connector add everything --registry io.github.modelcontextprotocol/server-everything`.
4. **Read its review** (about half a minute): the package, its publisher, digest and dependencies, what it may reach, its variables, its limits, and each tool. A tool's whole definition is a fold away (`invincible connector review <id> --tool <name>`). Nothing is added yet: **Not now**, or `--dismiss`, leaves it.
5. **Say what may run unasked.** Every tool asks you until you choose its class, or **Use its claims** (`--claims`) takes what it says of each: read, create and modify run freely, outward and delete ask you.
6. **Install** (asked once more, where a tool would run unasked), or `invincible connector review <id> --approve <review> [--claims] [--class <tool>=read …]`: exactly that review, and nothing else.
7. **A key it needs** goes in the vault, for it alone: on its card, or `invincible secret set <secret> --connector <id>` (its review names the secret, and never gets it).
8. **Use it.** Ask your agent, or `invincible connector call <id>.<tool> --arg name=value`. Its sandbox starts at its first call and stops after ten idle minutes.
9. **Who may.** Every agent may call it, until you make it **Your agent alone** (`invincible connector disallow <id> '*'`).
10. **Later.** **Check for an update** (`invincible connector update <id>`) is a review of its own, and so is another class for a tool (`--version` with the one you have). **Stop**, and removing it (`invincible connector stop | rm <id>`), end its sandbox; removed, what it kept goes too, and its key stays in the vault until you remove it.

What holds of it, and what doesn't: [SECURITY.md](SECURITY.md), "MCP servers shipped as packages".
