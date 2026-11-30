/*
 * What your agent is called, for the whole page (the lead's word of 30 November 2026): the owner's own name for it, as
 * its node says it (whoami's primaryName), and "Invincible" until it is named; as the iPhone's Primary.swift, Android's
 * Primary.kt and inv take it. Every place that shows its name takes it from here, a phone's and a desk's alike; a running
 * sentence still says "your agent".
 */

/** What it is called until it is named. */
export const UNNAMED = "Invincible";

let given: string | null = null;

/** The node's word for it, as whoami gave it: a name, or none (absent, or nothing but spaces). */
export function namePrimary(name: string | null | undefined): void {
  const said = name?.trim();
  given = said ? [...said].slice(0, 40).join("") : null;
}

/** What it is called. */
export const primaryName = (): string => given ?? UNNAMED;
