import type { NextConfig } from "next";

/**
 * Response headers, applied to every route.
 *
 * The app had none. That is survivable for a marketing site and not for this
 * one: the workspace holds medical records, and the patient-facing links carry
 * their authorisation in the URL, so both "who may frame this" and "who may see
 * where this request came from" are security questions here rather than
 * hygiene ones.
 *
 * The CSP is deliberately origin-shaped rather than nonce-shaped. Everything
 * this app loads is its own — fonts are self-hosted, there is no analytics tag
 * and no CDN — so `'self'` is not a compromise, it is the true answer, and it
 * is what stops an injected script from reaching a collector it controls. What
 * `'self'` cannot do is stop inline script, because Next's own bootstrap is
 * inline and removing `'unsafe-inline'` would need per-request nonces threaded
 * through middleware. That is a worthwhile next step and a much riskier change
 * than this one; the layers that do not depend on it are here now.
 */
/**
 * The one path allowed to talk to Meta.
 *
 * `/book/clinicti` is the agency workspace's own booking link — the page that
 * sells this software, where the visitor is a prospect and the form collects a
 * name and an email for a demo. Every other `/book/*` link belongs to a real
 * clinic, and there the visitor is a patient choosing a specialty: health data,
 * sensitive under Jordan's PDPL, and the reason this is a single exact path and
 * not `/book/:path*`.
 *
 * It must stay in step with the `vocabulary === "agency"` condition in
 * app/book/[bslug]/page.tsx. They are deliberately two separate fences —
 * qa-security asserts both, because either one alone is a line somebody could
 * change without seeing what it was holding.
 */
const PIXEL_PATH = "/book/clinicti";

/**
 * @param pixel  Whether this page may load the Meta pixel. Grants three
 *               origins and nothing else: the script, its image beacon, and the
 *               endpoint it posts events to. `connect-src` is the one that
 *               matters — anywhere else in this app it stays `'self'`, because a
 *               destination the browser will post to is an exfiltration route
 *               for any XSS that ever lands in the workspace.
 */
function csp(pixel = false): string {
  const dev = process.env.NODE_ENV !== "production";
  const fbScript = pixel ? " https://connect.facebook.net" : "";
  const fbImg = pixel ? " https://www.facebook.com" : "";
  const fbConnect = pixel ? " https://www.facebook.com https://connect.facebook.net" : "";
  return [
    "default-src 'self'",
    // 'unsafe-eval' is React Refresh's, and only in development.
    `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval'" : ""}${fbScript}`,
    // Tailwind's utilities are a stylesheet, but brand colour arrives as an
    // inline `style` attribute on the workspace shell.
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' data: blob:${fbImg}`,
    "font-src 'self'",
    "media-src 'self' blob:",
    // The signing page previews the consent PDF in an <object>, and the PDF
    // comes from our own API — see components/esign/signing-flow. 'none' here
    // would take the preview out of the patient flow.
    "object-src 'self'",
    "frame-src 'self' blob:",
    // SSE, the autosave endpoints, and nothing else.
    `connect-src 'self'${dev ? " ws: wss:" : ""}${fbConnect}`,
    "worker-src 'self' blob:",
    // No page here is ever meant to be embedded. Clickjacking a workspace means
    // clickjacking "delete this patient".
    "frame-ancestors 'none'",
    "base-uri 'self'",
    // Sign-in and every autosave post to our own origin. An injected form that
    // posts a session elsewhere is the cheap half of an XSS to close.
    "form-action 'self'",
    "upgrade-insecure-requests",
  ].join("; ");
}

const securityHeaders = (pixel = false) => [
  { key: "Content-Security-Policy", value: csp(pixel) },
  // Older browsers ignore frame-ancestors; this is the same instruction again.
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  /*
    The signing link and the invoice link ARE the credential — `/sign/<token>`
    is enough to open somebody's consent form. The browser default already
    withholds the path cross-origin, but this says so explicitly rather than
    depending on a default, and a clinic's own domain is same-origin anyway.
  */
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  /*
    Hardware this app never asks for should not be askable by anything injected
    into it — but the microphone is now hardware it *does* ask for, and an empty
    allowlist is not a stricter version of "ask the user", it is a refusal.
    `microphone=()` blocks the origin itself, so `getUserMedia` rejected before
    the browser ever showed a prompt, and a doctor pressing Record met a flat
    "denied" that no permission dialog had been offered for.

    `(self)` restores the ordinary behaviour: our own pages may ask, the person
    decides, and an injected iframe still cannot. The camera is now asked for
    too — the dental chart takes an intraoral camera's picture straight into
    the patient's file — and gets the same rule for the same reason. Everything
    else stays shut.

    Location (HR, 2026-12-05) is asked for by the same rule: a clock-in on the
    phone sends where it was pressed, once, and only when the person presses it.
  */
  {
    key: "Permissions-Policy",
    value: "camera=(self), microphone=(self), geolocation=(self), payment=(), usb=(), interest-cohort=()",
  },
  /*
    Two years, subdomains included. Both hosts are HTTPS-only already, so this
    costs nothing and removes the first plaintext request — the one where a
    session cookie can still be stolen on a clinic's café wifi.
  */
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
];

const nextConfig: NextConfig = {
  reactStrictMode: true,
  /*
    Deliberately NOT `output: "standalone"`. Its dependency tracing prunes files
    the Edge middleware adapter loads dynamically, and the container crashes at
    boot with a missing `async-storage/request-store`. A full node_modules costs
    image size and nothing else.
  */
  /*
    `next dev` and `next build` both write to the dist directory, and a build
    run while the dev server is live produces chunk errors that look like
    application bugs. Set NEXT_DIST_DIR to build into a scratch directory
    instead of stopping the dev server.
  */
  distDir: process.env.NEXT_DIST_DIR || ".next",
  serverExternalPackages: ["pg", "bcryptjs"],
  outputFileTracingExcludes: { "*": [".pgdata/**", "storage/**"] },
  eslint: { ignoreDuringBuilds: true },

  /*
    Finance → Analytics and the branches table became tabs of Reports
    (2026-12-03). Their old addresses are in bookmarks and in notifications
    the worker has already sent, so they lead to the new ones. Redirects here
    rather than pages in their old folders: the Finance layout would send a
    member who has Money but no Finance tab to the dashboard before the page
    ran. Not permanent — a browser would remember a 308 forever. The query
    (`?p=2025`) is carried over by Next.
  */
  async redirects() {
    return [
      { source: "/c/:slug/analytics", destination: "/c/:slug/reports/money", permanent: false },
      { source: "/c/:slug/branches", destination: "/c/:slug/reports/branches", permanent: false },
    ];
  },

  async headers() {
    return [
      /*
        Two rules, and they must not both match.

        Next applies *every* matching rule, so a broad `/:path*` plus an override
        for one page emits two `Content-Security-Policy` headers, and a browser
        given two enforces the intersection of both — which would leave the pixel
        blocked while looking, in the config, as though it had been allowed. The
        negative lookahead is what keeps exactly one of these two answering for
        any given request. qa-security checks the root, a medical booking page
        and this one, because that is the failure this shape is guarding against
        and it is invisible until something is served.
      */
      { source: `/:path((?!${PIXEL_PATH.slice(1)}).*)`, headers: securityHeaders() },
      { source: PIXEL_PATH, headers: securityHeaders(true) },
      /*
        The token pages, tightened one notch further.
        `no-referrer` because the URL itself is the secret: a patient who taps
        the clinic's Google Maps link from an invoice must not hand that link's
        token to Google, and `strict-origin-when-cross-origin` would.
      */
      {
        source: "/sign/:path*",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      { source: "/inv/:path*", headers: [{ key: "Referrer-Policy", value: "no-referrer" }] },
      { source: "/reset/:path*", headers: [{ key: "Referrer-Policy", value: "no-referrer" }] },
      { source: "/invite/:path*", headers: [{ key: "Referrer-Policy", value: "no-referrer" }] },
    ];
  },
};

export default nextConfig;
