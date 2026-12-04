/**
 * Where a request came from: the caller's address and browser.
 *
 * One rule for the address everywhere. `X-Forwarded-For` is a chain, and only
 * the entry the *closest* proxy appended is ours — everything to its left is
 * whatever the client chose to send. Reading the leftmost would let anybody
 * write their own address into the audit log, or mint a fresh rate-limit
 * bucket per request. So: the rightmost entry, else `X-Real-IP`.
 *
 * Safe to import from the worker and from scripts. `requestMeta()` only reaches
 * for `next/headers` inside a Next server (Next substitutes `NEXT_RUNTIME` per
 * bundle); anywhere else there is no request, and it says so with null.
 */

type HeaderSource = { get(name: string): string | null };

export function ipFromHeaders(h: HeaderSource): string | null {
  const chain = h.get("x-forwarded-for");
  if (!chain) return h.get("x-real-ip")?.trim() || null;
  const parts = chain.split(",").map((p) => p.trim()).filter(Boolean);
  return parts[parts.length - 1] || null;
}

/** Enough to tell one device from another; a full UA string is mostly noise. */
export function trimUserAgent(ua: string | null | undefined): string | null {
  if (!ua) return null;
  return ua.length > 300 ? ua.slice(0, 300) : ua;
}

export type RequestMeta = { ip: string | null; userAgent: string | null };

/**
 * The current request's address and browser, or null outside one — in the
 * worker, in a script, or inside `after()` where Next has already let go of the
 * request.
 */
export async function requestMeta(): Promise<RequestMeta | null> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return null;
  try {
    const { headers } = await import("next/headers");
    const h = await headers();
    return { ip: ipFromHeaders(h), userAgent: trimUserAgent(h.get("user-agent")) };
  } catch (e) {
    // Next signals "render this dynamically" by throwing; that must go through.
    const { unstable_rethrow } = await import("next/navigation");
    unstable_rethrow(e);
    return null;
  }
}
