/* What a server says of scopes (its challenge, its metadata, its token answer): untrusted words, taken as scopes are spelled and within bounds. */

/** A scope as RFC 6749 3.3 spells one: at most `most` of them (16), each at most 128 characters. */
export const scopeTokens = (scope: string | undefined, most = 16): string[] => [...new Set((scope ?? "").split(/\s+/).filter((t) => /^[\x21\x23-\x5b\x5d-\x7e]{1,128}$/.test(t)))].slice(0, most);

/** Scopes as they are kept or asked for: at most `most`, the first of them, and no more than `chars` of them in all. */
export function scopesWithin(scope: string | undefined, most: number, chars: number): string | undefined {
  const kept: string[] = [];
  for (const token of scopeTokens(scope, most)) if ([...kept, token].join(" ").length <= chars) kept.push(token);
  return kept.join(" ") || undefined;
}
/** What a server wants beyond your sign-in, as it is kept. */
export const wantedScopes = (scope: string | undefined): string | undefined => scopesWithin(scope, 16, 2048);
/** What a server allowed you, or lists, as it is kept and asked for: a service may have many. */
export const allowedScopes = (scope: string | undefined): string | undefined => scopesWithin(scope, 64, 4096);
