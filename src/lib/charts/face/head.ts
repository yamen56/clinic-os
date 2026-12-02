/**
 * Where a dot on one face picture is on the others.
 *
 * Yamen, 2026-11-08: "when I put the dot on one place it should be accurate and
 * in the spot exactly, and not show in the other spot — if I put something on
 * the left ear it should not disturb my work on the right ear."
 *
 * The five pictures are one head, seen from five sides (scripts/bake-face-head.ts
 * fits it to them). A dot is a spot on that head's skin: where around the head
 * it is, and how high. Another picture draws it where that spot is on it, and
 * only when that skin faces it, so the left ear's dots are never on the right
 * profile and a dot beside the nose stays beside the nose. Each turned picture
 * bends the head a little to meet its own eyes, nose, mouth and chin. The ears
 * stand out from the head and are matched by their own outline.
 *
 * A dot is kept as it was tapped (its picture and place on it), so nothing stored
 * changes when the fit is improved.
 */

import { ZONE_BY_KEY, zoneAt, zonesOn, type FaceView } from "./catalog";
import { HEAD_EAR, HEAD_FIT, HEAD_SLICES, HEAD_VIEWS } from "./head-data";

const ZONE_KEYS = new Set(ZONE_BY_KEY.keys());

type Pt = { x: number; y: number };
const DEG = Math.PI / 180;
/** The pictures' width over their height (945 × 1264): the head is measured across in widths. */
const ASPECT = 945 / 1264;

type Fit = { s2: number; c: [number, number, number][]; dx: number[]; dy: number[] };
type Ear = { side: "l" | "r"; bowl: Pt; rim: Pt[] };
type View = { psi: number; c: number; k: number; v: readonly (readonly number[])[]; fit: Fit | null; ears: Ear[] };

const flip = (p: Pt): Pt => ({ x: 1 - p.x, y: p.y });

function earOf(side: "l" | "r", pts: [number, number][], mirror: boolean): Ear {
  const all = pts.map(([x, y]) => (mirror ? flip({ x, y }) : { x, y }));
  return { side, bowl: all[0], rim: all.slice(1) };
}

function view(base: "front" | "left" | "front_left", mirror: boolean): View {
  const s = HEAD_VIEWS[base];
  const f = base === "front" ? null : HEAD_FIT[base];
  return {
    psi: (mirror ? -s.psi : s.psi) * DEG,
    c: mirror ? 1 - s.c : s.c,
    k: s.k,
    v: s.v,
    fit: f && {
      s2: 2 * f.sigma * f.sigma,
      c: f.c.map(([X, Y, Z]) => [mirror ? -X : X, Y, Z]),
      dx: f.dx.map((d) => (mirror ? -d : d)),
      dy: f.dy,
    },
    ears: base === "front" ? [earOf("l", HEAD_EAR.front, false), earOf("r", HEAD_EAR.front, true)] : [earOf(mirror ? "r" : "l", HEAD_EAR[base], mirror)],
  };
}

const VIEWS: Record<FaceView, View> = {
  front: view("front", false),
  front_left: view("front_left", false),
  left: view("left", false),
  front_right: view("front_left", true),
  right: view("left", true),
};

/* ── The head ─────────────────────────────────────────────────────────────── */

const { y0: Y0, dy: DY, s: SLICES } = HEAD_SLICES;
const YMAX = Y0 + DY * (SLICES.length - 1);

/** A height of the head: widest at depth zc, half-width a, front and back half-curves (see the bake script). */
type Slice = readonly number[];
function sliceAt(Y: number): Slice {
  const t = Math.min(Math.max((Y - Y0) / DY, 0), SLICES.length - 1);
  const i = Math.min(Math.floor(t), SLICES.length - 2);
  const f = t - i;
  return SLICES[i].map((v, j) => v + (SLICES[i + 1][j] - v) * f);
}

/** The skin at parameter t (0 the front middle, π/2 the patient's left, π the back): across and ahead, in picture widths. */
function pointOn(s: Slice, t: number): [number, number] {
  const [zc, a, bf, bb, nf, nb] = s;
  const front = Math.abs(t) <= Math.PI / 2;
  const n = front ? nf : nb;
  const sn = Math.sin(t);
  const cs = Math.abs(Math.cos(t)) ** (2 / n);
  return [a * Math.sign(sn) * Math.abs(sn) ** (2 / n), front ? zc + bf * cs : zc - bb * cs];
}

/** How squarely the skin there faces a picture: 1 straight at it, 0 edge on, below 0 turned away. */
function facing(s: Slice, t: number, v: View): number {
  const [, a, bf, bb, nf, nb] = s;
  const front = Math.abs(t) <= Math.PI / 2;
  const n = front ? nf : nb;
  const e = (2 * (n - 1)) / n;
  const nx = (Math.sign(Math.sin(t)) * Math.abs(Math.sin(t)) ** e) / a;
  const nz = ((front ? 1 : -1) * Math.abs(Math.cos(t)) ** e) / (front ? bf : bb);
  return (nx * Math.sin(v.psi) + nz * Math.cos(v.psi)) / (Math.hypot(nx, nz) || 1);
}

/** A height on the front picture, on this one; and back. */
function down(v: View, Y: number): number {
  const m = v.v;
  let i = 0;
  while (i < m.length - 2 && Y > m[i + 1][0]) i++;
  return m[i][1] + ((m[i + 1][1] - m[i][1]) * (Y - m[i][0])) / (m[i + 1][0] - m[i][0]);
}
function up(v: View, y: number): number {
  const m = v.v;
  let i = 0;
  while (i < m.length - 2 && y > m[i + 1][1]) i++;
  const Y = m[i][0] + ((m[i + 1][0] - m[i][0]) * (y - m[i][1])) / (m[i + 1][1] - m[i][1]);
  return Math.min(Math.max(Y, Y0), YMAX);
}

/** Across a picture, before bending. */
function across(v: View, s: Slice, t: number): number {
  const [X, Z] = pointOn(s, t);
  return v.c + v.k * (X * Math.cos(v.psi) - Z * Math.sin(v.psi));
}

/** How far a picture moves a spot of the head to meet its own eyes, nose, mouth and chin. */
function bend(v: View, t: number, Y: number): Pt {
  if (!v.fit) return { x: 0, y: 0 };
  const [X, Z] = pointOn(sliceAt(Y), t);
  const Yw = Y / ASPECT;
  let dx = 0;
  let dy = 0;
  for (let j = 0; j < v.fit.c.length; j++) {
    const [cx, cy, cz] = v.fit.c[j];
    const w = Math.exp(-((X - cx) ** 2 + (Yw - cy) ** 2 + (Z - cz) ** 2) / v.fit.s2);
    dx += v.fit.dx[j] * w;
    dy += v.fit.dy[j] * w;
  }
  return { x: dx, y: dy };
}

/**
 * The spot of the head under a place across a picture, at a height: of the skin
 * facing it, the one there. Off the head's edge, the edge.
 */
function under(v: View, x: number, Y: number): number {
  const s = sliceAt(Y);
  const N = 144;
  let pt = NaN;
  for (let i = 0; i < N; i++) {
    const t = -Math.PI + (2 * Math.PI * (i + 0.5)) / N;
    if (facing(s, t, v) <= 0) continue;
    const tx = across(v, s, t);
    if (x <= tx) {
      if (Number.isNaN(pt)) return t;
      let lo = pt;
      let hi = t;
      for (let k = 0; k < 24; k++) {
        const mid = (lo + hi) / 2;
        if (across(v, s, mid) < x) lo = mid;
        else hi = mid;
      }
      return (lo + hi) / 2;
    }
    pt = t;
  }
  return pt;
}

/* ── The ears ─────────────────────────────────────────────────────────────── */

/** Where a place is in the ear's fan of triangles (bowl, rim i, rim i+1), if it is on the ear. */
function onEar(ear: Ear, p: Pt): { i: number; b: [number, number, number] } | null {
  const n = ear.rim.length;
  for (let i = 0; i < n; i++) {
    const a = ear.bowl;
    const b = ear.rim[i];
    const c = ear.rim[(i + 1) % n];
    const d = (b.y - c.y) * (a.x - c.x) + (c.x - b.x) * (a.y - c.y);
    if (Math.abs(d) < 1e-12) continue;
    const l1 = ((b.y - c.y) * (p.x - c.x) + (c.x - b.x) * (p.y - c.y)) / d;
    const l2 = ((c.y - a.y) * (p.x - c.x) + (a.x - c.x) * (p.y - c.y)) / d;
    const l3 = 1 - l1 - l2;
    if (l1 >= -1e-9 && l2 >= -1e-9 && l3 >= -1e-9) return { i, b: [l1, l2, l3] };
  }
  return null;
}

/* ── A dot ────────────────────────────────────────────────────────────────── */

type Spot = { ear: "l" | "r"; i: number; b: [number, number, number] } | { t: number; Y: number };

/** The spot of the head a dot is on, from the picture it was put on. */
function spotOf(p: { x: number; y: number; v?: FaceView }): Spot {
  const v = VIEWS[p.v ?? "front"];
  for (const ear of v.ears) {
    const e = onEar(ear, p);
    if (e) return { ear: ear.side, ...e };
  }
  // Undo this picture's bending: a few rounds settle it.
  let Y = up(v, p.y);
  let t = under(v, p.x, Y);
  for (let k = 0; k < (v.fit ? 4 : 0); k++) {
    const d = bend(v, t, Y);
    Y = up(v, p.y - d.y);
    t = under(v, p.x - d.x, Y);
  }
  return { t, Y };
}

const SEEN: Map<string, Spot> = new Map();

/** The head under a dot, worked out once per dot. */
function spotFor(p: { x: number; y: number; v?: FaceView }): Spot {
  const key = `${p.v ?? "front"}:${p.x}:${p.y}`;
  let s = SEEN.get(key);
  if (!s) {
    s = spotOf(p);
    if (SEEN.size > 4000) SEEN.clear();
    SEEN.set(key, s);
  }
  return s;
}

/** Where the head model alone draws a spot on a picture; null when that picture does not see it. */
function modelPlace(s: Spot, view: FaceView, seenAt: number): Pt | null {
  const v = VIEWS[view];
  if ("ear" in s) {
    const ear = v.ears.find((e) => e.side === s.ear);
    if (!ear) return null;
    const n = ear.rim.length;
    const [a, b, c] = [ear.bowl, ear.rim[s.i], ear.rim[(s.i + 1) % n]];
    return { x: a.x * s.b[0] + b.x * s.b[1] + c.x * s.b[2], y: a.y * s.b[0] + b.y * s.b[1] + c.y * s.b[2] };
  }
  const sl = sliceAt(s.Y);
  if (facing(sl, s.t, v) < seenAt) return null;
  const d = bend(v, s.t, s.Y);
  const at = { x: across(v, sl, s.t) + d.x, y: down(v, s.Y) + d.y };
  // Behind an ear, where the ear stands in front of it.
  const side = s.t > 0 ? "l" : "r";
  if (Math.abs(s.t) > Math.PI / 2 && v.ears.some((e) => e.side === side && onEar(e, at))) return null;
  return at;
}

/* ── Kept to its part ─────────────────────────────────────────────────────── */

/*
  Yamen, 2026-12-03: "if I did a treatment on one point of the face I want it to
  only appear in that exact place when I switch the views, and even if we go to
  the opposite side of the face I want the point to not be shown because it was
  not done there … no overlapping, everything in its true place."

  The head model alone put about a third of the dots in another part of the face
  on another picture, and squeezed the far side of a turned head into a column of
  dots along its edge. So the model says where in its part a dot is, and the part
  it was recorded in has the last word:

  - A picture that does not show that part does not draw the dot (the right
    cheek is not on the left profile, whatever the model thinks).
  - Skin turned nearly edge-on to a picture is not drawn on it: there every dot
    lands on the outline, on top of the others. The middle of the face is the
    exception, drawn on both profiles, on the profile itself.
  - A dot is always inside its own part, as that picture reads its parts: one
    the model puts a little outside is drawn at the part's edge, and one the model
    cannot place (a tap on the far side of a turned head, where the skin is
    squeezed to a sliver) keeps its place within the part instead.
*/

/** The parts on the middle line of the head: their middle is on both profiles. */
const MIDDLE = new Set(["scalp", "forehead", "glabella", "nose", "lips", "chin", "neck", "occipital", "nape"]);
/** Within this of the middle line, in picture widths (about 3 mm), a spot is on it. */
const MID_BAND = 0.012;
/** Skin turned further from a picture than this (about 75°) is edge-on to it and not drawn there. */
const SEEN_AT = 0.25;
/** The side of the face a turned picture shows only as a sliver beside the nose: its far side. */
const FAR_SIDE: Partial<Record<FaceView, -1 | 1>> = { front_left: -1, front_right: 1 };
/** A tap on skin turned this far from its own picture is too squeezed to say exactly where on the head it is. */
const FIRM_AT = 0.3;

const OVALS = new Map<FaceView, Map<string, { x: number; y: number; w: number; h: number }>>();
function ovalOf(zone: string, view: FaceView) {
  let m = OVALS.get(view);
  if (!m) {
    m = new Map(zonesOn(view).map((z) => [z.key, { x: z.x, y: z.y, w: z.w, h: z.h }]));
    OVALS.set(view, m);
  }
  return m.get(zone);
}

/** On this picture, toward the middle of its part until the picture reads it as that part. */
function intoPart(at: Pt, zone: string, view: FaceView): Pt {
  if (zoneAt(at.x, at.y, view) === zone) return at;
  const o = ovalOf(zone, view)!;
  for (let i = 1; i <= 24; i++) {
    const f = i / 24;
    const q = { x: at.x + (o.x - at.x) * f, y: at.y + (o.y - at.y) * f };
    if (zoneAt(q.x, q.y, view) === zone) return q;
  }
  return { x: o.x, y: o.y };
}

/** The same place within its part, part to part: for a dot the model cannot place. */
function withinPart(p: Pt, zone: string, from: FaceView, view: FaceView): Pt {
  const a = ovalOf(zone, from);
  const b = ovalOf(zone, view)!;
  if (!a) return { x: b.x, y: b.y };
  let u = (p.x - a.x) / (a.w / 2);
  let w = (p.y - a.y) / (a.h / 2);
  const r = Math.hypot(u, w);
  if (r > 0.9) {
    u *= 0.9 / r;
    w *= 0.9 / r;
  }
  return intoPart({ x: b.x + (u * b.w) / 2, y: b.y + (w * b.h) / 2 }, zone, view);
}

/** How far outside its part's oval a place is, in the oval's own radii (1 is on its edge). */
function ovalReach(at: Pt, zone: string, view: FaceView): number {
  const o = ovalOf(zone, view)!;
  return Math.hypot((at.x - o.x) / (o.w / 2), (at.y - o.y) / (o.h / 2));
}

const PLACED: Map<string, Pt | null> = new Map();

/**
 * Where a dot marked on one picture is on another, or null when that picture
 * does not show it: another side of the head, a part this picture does not
 * show, or skin it sees only edge-on.
 *
 * `zone` is the part the dot was recorded in (worked out from where it is when
 * missing). `whole` is work recorded on a whole part, before dots: it is drawn
 * in the middle of that part on every picture that shows the part.
 */
export function placeOn(p: { x: number; y: number; v?: FaceView; zone?: string; whole?: boolean }, view: FaceView): Pt | null {
  const from = p.v ?? "front";
  if (from === view && !p.whole) return { x: p.x, y: p.y };
  const zone = p.zone ?? zoneAt(p.x, p.y, from);
  const key = `${from}:${p.x}:${p.y}:${zone}:${p.whole ? 1 : 0}>${view}`;
  if (PLACED.has(key)) return PLACED.get(key)!;
  const at = place(p, from, zone, view);
  if (PLACED.size > 8000) PLACED.clear();
  PLACED.set(key, at);
  return at;
}

function place(p: { x: number; y: number; whole?: boolean }, from: FaceView, zone: string | null, view: FaceView): Pt | null {
  // Without a part (an old point off the face), the model alone.
  if (!zone || !ZONE_KEYS.has(zone)) return modelPlace(spotFor({ ...p, v: from }), view, -0.03);
  const target = ovalOf(zone, view);
  if (!target) return null;
  if (p.whole) return { x: target.x, y: target.y };

  const s = spotFor({ ...p, v: from });
  if ("ear" in s) {
    // An ear's dot is on that ear, and on no picture that does not show it.
    if (!zone.startsWith("ear_") || `ear_${s.ear}` !== zone) return withinPart(p, zone, from, view);
    const at = modelPlace(s, view, -0.03);
    return at && intoPart(at, zone, view);
  }

  const sl = sliceAt(s.Y);
  const X = pointOn(sl, s.t)[0];
  const middle = MIDDLE.has(zone) && Math.abs(X) < MID_BAND;
  // The model's side of the head, against the part's: a right-hand part is on the patient's right.
  const side = zone.endsWith("_r") ? -1 : zone.endsWith("_l") ? 1 : 0;
  const sideAgrees = side === 0 || Math.abs(X) < MID_BAND || Math.sign(X) === side;
  const firm = !Number.isNaN(s.t) && sideAgrees && facing(sl, s.t, VIEWS[from]) >= FIRM_AT;

  if (!firm) {
    // Where the tap was is squeezed or on the wrong side by the model's account: keep its place in the part.
    if (side === 0) {
      // A middle part shows a side of itself on a profile: not the other side's.
      if ((view === "left" && X < -MID_BAND) || (view === "right" && X > MID_BAND)) return null;
    } else if (FAR_SIDE[view] === side) {
      // Nor is it squeezed onto the sliver a turned head shows of the other side.
      return null;
    }
    return withinPart(p, zone, from, view);
  }

  /*
    On the middle line a picture sees the dot when it sees the middle line there:
    a profile, at its outline. Judged on the line itself, because the lips and the
    nose are pointed — a tap a hair off the middle is skin already turned away from
    the other profile, by the model's sums.
  */
  if (middle && facing(sl, Math.abs(s.t) < Math.PI / 2 ? 0 : Math.PI, VIEWS[view]) < -0.03) return null;
  const at = modelPlace(s, view, middle ? -2 : SEEN_AT);
  if (!at) return null;
  if (zoneAt(at.x, at.y, view) === zone) return at;
  // A little outside its part: drawn at its edge. Far outside: the model is lost there; its place in the part.
  return MIDDLE.has(zone) || ovalReach(at, zone, view) <= 2 ? intoPart(at, zone, view) : withinPart(p, zone, from, view);
}
