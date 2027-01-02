import type { CrossSection, ManifoldToplevel } from "manifold-3d";
import { freeManifold } from "@/lib/manifoldHandle";
import { hash3, maskTest, type SurfaceTextureSettings } from "@/lib/surfaceTexture";
import { dot, flatFaces, SLIVER, type Vec2, type Vec3, type Wall } from "@/lib/surfaceTextureLooseBricks";
import { LOOSE_TILE_KINDS, roofPieceWidth, roofTileLay, type LooseTileKind } from "@/lib/surfaceTextureRoof";

/**
 * Loose roof tiles (Discussion #3132): the roof pattern of slate, S-shaped tiles or beaver tails as one exact body per
 * tile, on the flat faces of a body that stays as it was, as loose bricks are (surfaceTextureLooseBricks.ts). Here it is
 * worked out where the tiles lie and how each is cut; the CAD kernel builds them (cadRoofTile.ts), tiles alike once.
 *
 * Every tile leans as in the relief: its lower edge stands the full depth out of the face, its upper end goes under the
 * course above. All tiles of a face are parallel, so they never lie in each other. The courses go from a face's lower
 * edge up, and faces as steep as each other that begin at the same height share them, so they meet along a hip.
 *
 * Where two faces with tiles meet, both are cut along the plane between them; beside a face without (a chimney's side)
 * they end at it. A piece too narrow to print is left out.
 */

/** A name the editor shows in the person's language (shapeCatalog.ts, displayShapeName). */
export const LOOSE_TILE_NAME = "Loose roof tile";
/** More tiles than this are too much for a design: each round one carries a mesh and an exact body of about 0.1 MB. */
export const LOOSE_TILES_MAX: Record<LooseTileKind, number> = { slate: 1500, sTile: 500, beaver: 500 };
/** How far a tile reaches into the face, mm, so that a slicer joins the two. */
export const TILE_EMBED = 0.2;
/** How far under the face what is cut off a tile begins: below its foot. */
export const TILE_FOOT = TILE_EMBED + 0.1;
/** Between a tile's upper end and the next one's lower edge, and beside an S-shaped tile, mm. */
const SEAM = 0.05;

/** An edge a tile is cut along at a slant: `along` from `at`, all in the tile's u and v; what lies further `out` than `slope` times the height over the face goes. */
export type TileBevel = { at: Vec2; along: Vec2; out: Vec2; slope: number };
/** How a tile is made, in its own frame: u along the course from its left joint, v up the slope from its course's line, n out of the face. */
export type TileForm = {
  kind: LooseTileKind;
  width: number;
  course: number;
  depth: number;
  gap: number;
  /** How far its top lies over the face at its lower edge, mm: the depth, or a little less for a slate. */
  high: number;
  /** Outlines [u, v] cut out of it straight through. */
  cuts: Vec2[][];
  bevels: TileBevel[];
};
export type LooseTile = { at: Vec3; u: Vec3; v: Vec3; n: Vec3; form: number };
export type LooseTiles = {
  tiles: LooseTile[];
  forms: TileForm[];
  /** How many there are, or would be when they are `tooMany` (then none are given). */
  count: number;
  /** Whether faces that would get tiles stayed plain because they are not flat. */
  curved: boolean;
  tooMany: boolean;
};

/** The covering of a texture that lays loose tiles, or null. */
export function looseTileKind(s: SurfaceTextureSettings | undefined): LooseTileKind | null {
  return s?.pattern === "roof" ? LOOSE_TILE_KINDS.find((kind) => kind === s.roofType) ?? null : null;
}

/**
 * A tile's measures: `lean` the angle it leans out of the face, `from` and `to` its lower edge and upper end along itself,
 * `left` and `right` its sides, `round` how far a beaver tail's end reaches up beside its tip (0 for the others).
 */
export function tileMeasures({ kind, width, course, depth, gap }: Pick<TileForm, "kind" | "width" | "course" | "depth" | "gap">) {
  const lean = Math.atan(Math.min(roofTileLay(kind).drop * depth, course / 2) / course);
  const to = course * Math.cos(lean);
  const side = kind === "sTile" ? SEAM / 2 : Math.min(Math.max(gap, SEAM) / 2, 0.4 * width);
  return { lean, from: Math.min(SEAM, 0.1 * to), to, left: side, right: width - side, round: kind === "beaver" ? Math.min(0.45 * course, 0.8 * (width / 2 - side)) : 0 };
}

/** The radius of the circle a beaver tail's end is part of. */
export const tailRadius = (half: number, round: number) => (half * half + round * round) / (2 * round);

/** An edge of a face its tiles are cut along: `laid` when the face beyond has tiles too. */
type Cut = { a: Vec2; b: Vec2; out: Vec2; slope: number; laid: boolean };
/** A tile may reach this many depths out over an edge to the plane between two faces; at a very sharp one it ends there. */
const REACH = 3;

const plus = (p: Vec2, q: Vec2, times: number): Vec2 => [p[0] + times * q[0], p[1] + times * q[1]];
const along2 = (p: Vec2, q: Vec2) => p[0] * q[0] + p[1] * q[1];
const near = (p: Vec2, q: Vec2) => Math.hypot(p[0] - q[0], p[1] - q[1]) < 1e-2;
const turn = (ring: Vec2[]) => ring.reduce((sum, [x, y], i) => sum + x * ring[(i + 1) % ring.length][1] - ring[(i + 1) % ring.length][0] * y, 0);
/** Counter-clockwise, so that outlines over each other add up. */
const ccw = (ring: Vec2[]) => (turn(ring) < 0 ? [...ring].reverse() : ring);

/** The settings' tiles on a body's flat faces; `positions` its triangles in the inside frame. */
export function looseTiles(runtime: ManifoldToplevel, positions: ArrayLike<number>, s: SurfaceTextureSettings): LooseTiles {
  const kind = looseTileKind(s);
  if (!kind) return { tiles: [], forms: [], count: 0, curved: false, tooMany: false };
  const made: CrossSection[] = [];
  const keep = (section: CrossSection) => {
    made.push(section);
    return section;
  };
  const outline = (...rings: Vec2[][]) => keep(new runtime.CrossSection(rings.map(ccw), "NonZero"));
  try {
    const W0 = roofPieceWidth(kind, s.spacing, s.roofWidth);
    const body = flatFaces(runtime, keep, positions, s, [W0 / 2, s.spacing / 2], true);
    const { flats, curved } = body;
    const laid = new Set(flats.map(({ id }) => id));
    const max = LOOSE_TILES_MAX[kind];
    // Far too many to work out one by one.
    const about = Math.round(flats.reduce((sum, { whole }) => sum + whole.area(), 0) / (W0 * s.spacing));
    if (about > 10 * max) return { tiles: [], forms: [], count: about, curved, tooMany: true };
    const masked = maskTest(s.masks);
    const edges = faceCuts(body, laid);
    const tiles: LooseTile[] = [];
    const forms: TileForm[] = [];
    const known = new Map<string, number>();
    for (const { wall, id, whole, open, around, min, max: most } of flats) {
      // Whole courses up the longest of the faces that share them.
      const alike = flats.filter((face) => Math.abs(face.wall.n[1] - wall.n[1]) < 1e-3 && Math.abs(heightAt(face.wall, face.min[1]) - heightAt(wall, min[1])) < 1e-2);
      const long = Math.max(...alike.map((face) => face.max[1] - face.min[1]));
      const course = long / Math.max(1, Math.round(long / s.spacing));
      const across = most[0] - min[0];
      const columns = Math.max(1, Math.round(across / W0));
      const size = { kind, width: across / columns, course, depth: s.depth, gap: s.roofGap };
      const { lean, to, left, right, round } = tileMeasures(size);

      const [sides, beside] = [edges.get(id) ?? [], around.flatMap(({ way, outline: ring }) => regionCuts(wall, way, ring))];
      const cuts = [...sides, ...beside];
      const grown = (some: readonly Cut[]) => some.filter(({ slope }) => slope > 0).map(({ a, b, out, slope }) => [plus(a, out, -1e-3), plus(b, out, -1e-3), plus(b, out, Math.min(slope, REACH) * s.depth), plus(a, out, Math.min(slope, REACH) * s.depth)]);
      // Where two such edges meet in a tip, the tiles reach out to where both planes meet.
      const tips = sides.flatMap((one, i) => sides.slice(i + 1).flatMap((two): Vec2[][] => {
        const tip = one.laid && two.laid && one.slope > 0 && two.slope > 0 ? [one.a, one.b].find((end) => near(end, two.a) || near(end, two.b)) : undefined;
        if (!tip || along2(one.out, [two.a[0] + two.b[0] - 2 * tip[0], two.a[1] + two.b[1] - 2 * tip[1]]) >= 0) return [];
        const [p, q] = [one, two].map(({ slope }) => Math.min(slope, REACH) * s.depth);
        return [[tip, plus(tip, one.out, p), plus(plus(tip, one.out, p), two.out, q), plus(tip, two.out, q)]];
      }));
      // Over a region kept free they may lean as well, but not off the face beside it.
      const [over, into] = [[...grown(sides), ...tips], grown(beside)];
      const room = over.length ? keep(whole.add(outline(...over))) : whole;
      const free = into.length ? keep(room.add(keep(outline(...into).intersect(open)))) : room;
      const lost = cuts.filter(({ slope }) => slope < 0).map(({ a, b, out, slope }) => [a, b, plus(b, out, slope * s.depth), plus(a, out, slope * s.depth)]);
      const firm = lost.length ? keep(whole.subtract(outline(...lost))) : whole;
      const bevels = cuts.map((cut) => bevelOf(cut, cuts, s.depth));

      const rows = Math.ceil((most[1] - min[1]) / course - 1e-6);
      const { half } = roofTileLay(kind);
      // A tile seen from above, and the rectangle it stays within where it leans.
      const foot = footprint(size);
      const top = to * Math.cos(lean) + s.depth * Math.sin(lean) + round;
      for (let row = 0; row < rows; row += 1) {
        const shift = half && row % 2 ? 0.5 : 0;
        for (let column = shift ? -1 : 0; column < columns; column += 1) {
          const origin: Vec2 = [min[0] + (column + shift) * size.width, min[1] + row * course];
          const own = (ring: Vec2[]) => ring.map((point) => plus(point, origin, 1));
          const before = made.length;
          const [u0, u1, v0, v1] = [origin[0] + left, origin[0] + right, origin[1], origin[1] + top];
          const box = outline([[u0, v0], [u1, v0], [u1, v1], [u0, v1]]);
          const inside = keep(free.intersect(box)).area() > box.area() - 1e-6;
          const pieces = inside ? [] : keep(outline(own(foot)).intersect(free)).decompose().map(keep);
          const beyond = inside ? null : keep(outline([[u0 - 1, v0 - 1], [u1 + 1, v0 - 1], [u1 + 1, v1 + 1], [u0 - 1, v1 + 1]]).subtract(free));
          for (const piece of inside ? [null] : pieces) {
            // Narrower than a nozzle's line: nothing a printer makes.
            if (piece ? keep(keep(piece.intersect(firm)).offset(-SLIVER / 2)).isEmpty() : Math.min(u1 - u0, course) < SLIVER) continue;
            const bounds = piece?.bounds() ?? { min: [u0, v0], max: [u1, v0 + course] };
            const middle = spaceOf(wall, [(bounds.min[0] + bounds.max[0]) / 2, (bounds.min[1] + bounds.max[1]) / 2]);
            if (masked?.(middle[0], -middle[2], middle[1])) continue;
            const others = piece ? pieces.filter((other) => other !== piece).map((other) => keep(other.offset(1e-2))) : [];
            const off = beyond ? (others.length ? keep(beyond.add(keep(runtime.CrossSection.union(others)))) : beyond) : null;
            const form: TileForm = {
              ...size,
              // Each slate a little thicker or thinner, as in the relief: in four steps, so that many are still alike.
              high: kind === "slate" ? s.depth * (0.88 + 0.04 * Math.min(3, Math.floor(4 * hash3(column + id * 7919, row, s.seed + 3)))) : s.depth,
              cuts: off ? simpleRings(runtime, keep, off).map((ring) => ring.map((point) => plus(point, origin, -1))) : [],
              bevels: bevels.filter((bevel) => touches(bevel, [u0, v0], [u1, v1], s.depth)).map((bevel) => ({ ...bevel, at: plus(bevel.at, origin, -1) })),
            };
            const key = JSON.stringify(form, (_, value) => (typeof value === "number" ? Math.round(value * 1e4) / 1e4 || 0 : value));
            if (!known.has(key)) known.set(key, forms.push(form) - 1);
            tiles.push({ at: spaceOf(wall, origin), u: wall.u, v: wall.v, n: wall.n, form: known.get(key)! });
          }
          made.splice(before).forEach(freeManifold);
        }
      }
    }
    return tiles.length > max ? { tiles: [], forms: [], count: tiles.length, curved, tooMany: true } : { tiles, forms, count: tiles.length, curved, tooMany: false };
  } finally {
    made.forEach(freeManifold);
  }
}

const spaceOf = ({ u, v, n, d }: Wall, [x, y]: Vec2) => [0, 1, 2].map((k) => x * u[k] + y * v[k] + d * n[k]) as Vec3;
const heightAt = (wall: Wall, v: number) => v * wall.v[1] + wall.d * wall.n[1];

/** A tile's outline seen from above, its rounds in short straight pieces. */
function footprint(size: Parameters<typeof tileMeasures>[0]): Vec2[] {
  const { left, right, round } = tileMeasures(size);
  const { width, course } = size;
  if (!round) return [[left, 0], [right, 0], [right, course], [left, course]];
  const half = width / 2 - left, radius = tailRadius(half, round);
  const sag = (x: number) => radius - Math.sqrt(Math.max(0, radius * radius - x * x));
  const steps = Array.from({ length: 17 }, (_, i) => left + ((right - left) * i) / 16);
  // Above, room for the two tails of the next course.
  return [...steps.map((x): Vec2 => [x, sag(x - width / 2)]), ...steps.reverse().map((x): Vec2 => [x, course + Math.min(round, sag(Math.min(x, width - x)))])];
}

/** The edges of every face with tiles where these are cut at a slant, edges in one line as one. */
function faceCuts({ walls, wallOf, indices, point, normalOf }: ReturnType<typeof flatFaces>, laid: ReadonlySet<number>) {
  const sides = new Map<string, number[]>();
  const keyOf = (t: number, k: number) => {
    const a = indices[t * 3 + k], b = indices[t * 3 + ((k + 1) % 3)];
    return a < b ? `${a}|${b}` : `${b}|${a}`;
  };
  for (let t = 0; t < wallOf.length; t += 1) for (let k = 0; k < 3; k += 1) {
    const key = keyOf(t, k), known = sides.get(key);
    if (known) known.push(t);
    else sides.set(key, [t]);
  }
  const all = new Map<number, Cut[]>();
  for (let t = 0; t < wallOf.length; t += 1) {
    const id = wallOf[t];
    if (!laid.has(id)) continue;
    const wall = walls[id];
    for (let k = 0; k < 3; k += 1) {
      const other = sides.get(keyOf(t, k))!.find((one) => one !== t);
      if (other === undefined || wallOf[other] === id) continue;
      const [a, b, c] = [0, 1, 2].map((i): Vec2 => {
        const p = point(indices[t * 3 + ((k + i) % 3)]);
        return [dot(p, wall.u), dot(p, wall.v)];
      });
      const long = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (long < 1e-6) continue;
      let out: Vec2 = [(b[1] - a[1]) / long, (a[0] - b[0]) / long];
      if (along2(out, plus(c, a, -1)) > 0) out = [-out[0], -out[1]];
      const beyond = laid.has(wallOf[other]);
      const normal = beyond ? walls[wallOf[other]].n : normalOf(other);
      const turned = dot(normal, wall.n);
      const away = dot(normal, wall.u) * out[0] + dot(normal, wall.v) * out[1];
      if (Math.abs(away) < 1e-4 || (!beyond && away > 0)) continue;
      const slope = beyond ? Math.sign(away) * Math.sqrt((1 - turned) / Math.max(1e-9, 1 + turned)) : -turned / away;
      if (Math.abs(slope) < 1e-3) continue;
      const list = all.get(id) ?? [];
      if (!list.length) all.set(id, list);
      joinOn(list, { a, b, out, slope, laid: beyond });
    }
  }
  return all;
}

/** Adds an edge to a list, or to one in it that it goes on from in the same line. */
function joinOn(list: Cut[], cut: Cut) {
  let { a, b } = cut;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const one = list[i];
    if (one.laid !== cut.laid || Math.abs(one.slope - cut.slope) > 1e-4 || along2(one.out, cut.out) < 1 - 1e-7 || !(near(one.a, a) || near(one.a, b) || near(one.b, a) || near(one.b, b))) continue;
    // The two ends furthest from each other.
    const way: Vec2 = [-cut.out[1], cut.out[0]];
    const ends = [a, b, one.a, one.b].sort((p, q) => along2(p, way) - along2(q, way));
    [a, b] = [ends[0], ends[3]];
    list.splice(i, 1);
  }
  list.push({ ...cut, a, b });
}

/** The edges of a region kept free for a part glued on (a chimney, a dormer): its sides go on from there along `way`, and the tiles end at them. */
function regionCuts(wall: Wall, way: Vec3, ring: Vec2[]): Cut[] {
  const round = Math.sign(turn(ring));
  return ring.flatMap((a, i): Cut[] => {
    const b = ring[(i + 1) % ring.length];
    const long = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (long < 1e-6) return [];
    const out: Vec2 = [(-round * (b[1] - a[1])) / long, (round * (b[0] - a[0])) / long];
    const slope = (dot(way, wall.u) * out[0] + dot(way, wall.v) * out[1]) / dot(way, wall.n);
    return Math.abs(slope) < 1e-3 ? [] : [{ a, b, out, slope, laid: false }];
  });
}

/** What the kernel cuts off along an edge; where it ends at another one between two faces with tiles, on past its end, so that no tile stands out through the tip. */
function bevelOf(cut: Cut, cuts: readonly Cut[], depth: number): TileBevel {
  const long = Math.hypot(cut.b[0] - cut.a[0], cut.b[1] - cut.a[1]);
  const way: Vec2 = [(cut.b[0] - cut.a[0]) / long, (cut.b[1] - cut.a[1]) / long];
  const past = (end: Vec2) => {
    const next = cut.laid && cut.slope > 0 ? cuts.filter((other) => other !== cut && other.laid && (near(other.a, end) || near(other.b, end))) : [];
    // As far as tiles reach out over the other edge, seen along this one, and some more as both planes lean.
    return next.length ? Math.max(...next.map(({ slope, out }) => (Math.min(REACH, Math.max(Math.abs(slope), Math.abs(cut.slope))) * (slope > 0 ? 1.5 : 1) * depth) / Math.max(0.3, Math.abs(along2(way, out))))) + 0.05 : 0;
  };
  const [before, after] = [past(cut.a), past(cut.b)];
  return { at: plus(cut.a, way, -before), along: [way[0] * (long + before + after), way[1] * (long + before + after)], out: cut.out, slope: cut.slope };
}

/** How far out of its edge a bevel takes something away, between its plane below the tile's foot and at its top. */
export function bevelReach(slope: number, depth: number): Vec2 {
  const ends = [slope * -TILE_FOOT, slope * depth];
  return [Math.min(...ends), Math.max(...ends, 0) + 0.05];
}

/** Whether a bevel takes anything away within a rectangle. */
function touches({ at, along, out, slope }: TileBevel, lo: Vec2, hi: Vec2, depth: number) {
  const [from, to] = bevelReach(slope, depth);
  const ring = [plus(at, out, from), plus(at, out, to), plus(plus(at, along, 1), out, to), plus(plus(at, along, 1), out, from)];
  if ([0, 1].some((k) => Math.max(...ring.map((p) => p[k])) <= lo[k] || Math.min(...ring.map((p) => p[k])) >= hi[k])) return false;
  const box: Vec2[] = [lo, [hi[0], lo[1]], hi, [lo[0], hi[1]]];
  const span = (way: Vec2) => box.map((p) => along2(plus(p, at, -1), way));
  const off = span(out), on = span(along), long = along2(along, along);
  return Math.max(...off) > from && Math.min(...off) < to && Math.max(...on) > 0 && Math.min(...on) < long;
}

/** An outline's parts as rings without holes: one round a hole is cut in two through it. */
function simpleRings(runtime: ManifoldToplevel, keep: (section: CrossSection) => CrossSection, section: CrossSection): Vec2[][] {
  return section.isEmpty() ? [] : keep(section.simplify(1e-4)).decompose().map(keep).flatMap((part) => {
    const rings = part.toPolygons() as Vec2[][];
    // The kernel makes no edge between two points in the same place.
    if (rings.length === 1) return rings.map((ring) => ring.filter((p, i) => Math.hypot(p[0] - ring[(i + 1) % ring.length][0], p[1] - ring[(i + 1) % ring.length][1]) > 2e-3)).filter((ring) => ring.length > 2);
    const hole = rings.find((ring) => turn(ring) < 0) ?? rings[1];
    const at = (Math.min(...hole.map(([x]) => x)) + Math.max(...hole.map(([x]) => x))) / 2;
    const { min, max } = part.bounds();
    return [[min[0] - 1, at], [at, max[0] + 1]].flatMap(([from, to]) => simpleRings(runtime, keep, keep(part.intersect(keep(new runtime.CrossSection([[[from, min[1] - 1], [to, min[1] - 1], [to, max[1] + 1], [from, max[1] + 1]]], "NonZero"))))));
  });
}
