/*
 * The site's only script, and nothing needs it: without it a command is selected whole with one tap. With it, Copy
 * appears beside each command (Command.astro).
 */

for (const button of document.querySelectorAll<HTMLButtonElement>("button[data-copy]")) {
  const label = button.querySelector<HTMLElement>("[data-copy-label]");
  const what = button.dataset.what ?? "the command";
  let reset = 0;
  button.hidden = false;
  button.addEventListener("click", async () => {
    let said = "Copied";
    try {
      await navigator.clipboard.writeText(button.dataset.copy ?? "");
    } catch {
      // No clipboard for this page (an old browser, a refused permission): select the line, so a keystroke copies it.
      const line = button.parentElement?.querySelector(".command-text");
      if (line) getSelection()?.selectAllChildren(line);
      said = "Selected";
    }
    if (label) label.textContent = said;
    button.setAttribute("aria-label", `${said} ${what}`);
    button.dataset.done = "";
    clearTimeout(reset);
    reset = window.setTimeout(() => {
      if (label) label.textContent = "Copy";
      button.setAttribute("aria-label", `Copy ${what}`);
      delete button.dataset.done;
    }, 2000);
  });
}
