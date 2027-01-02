import type { OcctKernel, ShapeHandle } from "occt-wasm";
import { isKernelMemoryFault } from "@/lib/kernelFault";
import { dot, SLIVER } from "@/lib/surfaceTextureLooseBricks";
import { bevelReach, TILE_EMBED, TILE_FOOT, tailRadius, tileMeasures, type LooseTile, type LooseTiles, type TileForm } from "@/lib/surfaceTextureLooseTiles";
import { S_TILE_TURNS } from "@/lib/surfaceTextureRoof";

/*
 * One loose roof tile as an exact body (see surfaceTextureLooseTiles.ts). Its rounds are true arcs: with free curves a
 * roof of beaver tails took more than a minute to build and its tiles weighed many times as much.
 *
 * It is built in its own frame as it lies on a table: x along the course, y out of the face, z down the slope.
 */

type Point = [u: number, v: number, n: number];
/** A side of an outline to `to`, straight, or an arc through `via`. */
type Side = { to: Point; via?: Point };

function pulled(cad: OcctKernel, start: Point, sides: readonly Side[], [du, dv, dn]: Point) {
  const at = ([u, v, n]: Point) => ({ x: u, y: n, z: -v });
  let from = start;
  const edges = sides.map(({ to, via }) => {
    const edge = via ? cad.makeArcEdge(at(from), at(via), at(to)) : cad.makeLineEdge(at(from), at(to));
    from = to;
    return edge;
  });
  return cad.extrude(cad.makeFace(cad.makeWire(edges)), du, dn, -dv);
}

const polygon = (cad: OcctKernel, points: readonly Point[], way: Point) => pulled(cad, points[0], [...points.slice(1), points[0]].map((to) => ({ to })), way);

/** From a lowest to a highest place of a wave or back, level at both: two arcs alike. */
function wave([x0, y0]: readonly [number, number], [x1, y1]: readonly [number, number]): { via: [number, number]; to: [number, number] }[] {
  const dx = x1 - x0, dy = y1 - y0;
  const radius = (dx * dx + dy * dy) / (4 * Math.abs(dy)), angle = Math.asin(Math.min(1, dx / 2 / radius)) / 2;
  const up = Math.sign(dy) * radius * (1 - Math.cos(angle)), on = radius * Math.sin(angle);
  return [{ via: [x0 + on, y0 + up], to: [x0 + dx / 2, y0 + dy / 2] }, { via: [x1 - on, y1 - up], to: [x1, y1] }];
}

/** The whole tile, its foot level under the face. */
function wholeTile(cad: OcctKernel, form: TileForm): ShapeHandle {
  const { lean, from, to, left, right, round } = tileMeasures(form);
  const { kind, width, depth } = form;
  const cos = Math.cos(lean), sin = Math.sin(lean);
  /** A point `t` along the tile and `h` over its own plane, in the face's v and n. */
  const placed = (u: number, t: number, h: number): Point => [u, t * cos + h * sin, h * cos - t * sin];
  if (kind === "slate") {
    // Down from its top along its ends to the foot.
    const foot = (t: number): Point => placed(left, t, (t * sin - TILE_EMBED) / cos);
    return polygon(cad, [foot(from), placed(left, from, form.high), placed(left, to, form.high), foot(to)], [right - left, 0, 0]);
  }
  const deep = -(TILE_EMBED + 0.5 + (to + round) * sin);
  let tile: ShapeHandle;
  if (kind === "sTile") {
    // On a tile narrower than it is thick the wave is lower: one higher than it is wide would hang over itself.
    const places = S_TILE_TURNS.map(([at, down]): [number, number] => [left + at * (right - left), depth - down * Math.min(depth, 0.8 * (right - left))]);
    const sides = places.slice(1).flatMap((place, i) => wave(places[i], place)).map(({ via, to: end }): Side => ({ via: placed(via[0], from, via[1]), to: placed(end[0], from, end[1]) }));
    const start = placed(places[0][0], from, places[0][1]);
    tile = pulled(cad, start, [...sides, { to: placed(right, from, deep) }, { to: placed(left, from, deep) }, { to: start }], [0, (to - from) * cos, -(to - from) * sin]);
  } else {
    // Round below; above, room for the round ends of the two tiles of the next course.
    const middle = width / 2, radius = tailRadius(middle - left, round);
    const sag = (x: number) => radius - Math.sqrt(Math.max(0, radius * radius - x * x));
    const at = (u: number, t: number) => placed(u, t, deep);
    const up = (u: number) => at(u, to + sag(Math.min(u, width - u)));
    tile = pulled(cad, at(left, from + round), [
      { via: at(middle, from), to: at(right, from + round) },
      { to: up(right) },
      { via: up((right + middle + left) / 2), to: up(middle + left) },
      { to: up(middle - left) },
      { via: up(middle / 2), to: up(left) },
      { to: at(left, from + round) },
    ], [0, (depth - deep) * sin, (depth - deep) * cos]);
  }
  const far = to + round + depth - deep + 1;
  return cad.cut(tile, polygon(cad, [[-1, -far, -TILE_EMBED], [width + 1, -far, -TILE_EMBED], [width + 1, far, -TILE_EMBED], [-1, far, -TILE_EMBED]], [0, 0, 2 * deep]));
}

/** How much two bodies have in common, mm3: now and then the kernel finds nothing one way round and the right thing the other. */
const shared = (cad: OcctKernel, a: ShapeHandle, b: ShapeHandle) => cad.getVolume(cad.common(a, b)) || cad.getVolume(cad.common(b, a));

/**
 * `tile` without what the cutter takes, or null when nothing is left. Now and then the kernel gives back nothing, or an
 * unsound body, where a cutter just touches an edge: what is left is measured, and the cut made again a hair larger.
 */
function trimmed(cad: OcctKernel, tile: ShapeHandle, cutter: (grow: number) => ShapeHandle): ShapeHandle | null {
  const before = cad.getVolume(tile);
  for (const grow of [0, 0.002, 0.005, -0.002, 0.011]) {
    try {
      const tool = cutter(grow);
      const left = cad.getSubShapes(cad.cut(tile, tool), "solid").map((solid) => ({ solid, volume: cad.getVolume(solid) })).sort((a, b) => b.volume - a.volume);
      const volume = left.reduce((sum, one) => sum + one.volume, 0);
      // All or nothing gone: only so when the two have as much in common. A crumb beside the tile goes as well.
      if ((!left.length || before - volume < 1e-3 * before) && Math.abs(before - volume - shared(cad, tile, tool)) > 1e-3 * before) continue;
      if (!left.length) return null;
      if (cad.isValid(left[0].solid)) return left[0].solid;
    } catch (error) {
      if (isKernelMemoryFault(error)) throw error;
    }
  }
  throw new Error("OpenCascade could not cut a roof tile");
}

/** A tile with its cuts, in its own frame; null where nothing a printer can make is left of it. */
function buildRoofTile(cad: OcctKernel, form: TileForm, whole: ShapeHandle): ShapeHandle | null {
  let tile: ShapeHandle | null = whole;
  const [low, high] = [-TILE_FOOT, form.depth + 0.1];
  for (const ring of form.cuts) {
    tile = tile && trimmed(cad, tile, (grow) => polygon(cad, ring.map(([u, v]): Point => [u + grow, v + grow, low]), [0, 0, high - low]));
  }
  for (const { at, along, out, slope } of form.bevels) {
    const [, far] = bevelReach(slope, high);
    const place = (off: number, n: number): Point => [at[0] + off * out[0], at[1] + off * out[1], n];
    tile = tile && trimmed(cad, tile, (grow) => polygon(cad, [place(slope * low - grow, low), place(far, low), place(far, high), place(slope * high - grow, high)], [along[0], along[1], 0]));
  }
  return tile && printable(cad, tile) ? tile : null;
}

function printable(cad: OcctKernel, tile: ShapeHandle) {
  const { xmin, xmax, zmin, zmax } = cad.getBoundingBox(tile);
  return xmax - xmin >= SLIVER && zmax - zmin >= SLIVER && cad.getVolume(tile) >= SLIVER ** 3;
}

/** A tile's own frame (x, y and z of its body) in the design. */
const frameOf = ({ u, v, n }: LooseTile) => [u, n, v.map((value) => -value)];

/** Tiles of one face lie side by side: no two of them can reach into each other. */
const sameFace = (a: LooseTile, b: LooseTile) => dot(a.n, b.n) > 1 - 1e-6 && Math.abs(dot(a.n, a.at) - dot(b.n, b.at)) < 1e-2;

/**
 * All tiles of a roof: `bodies` in their own frames, tiles alike once, and for every tile which one is its own (-1: none
 * is left). Round the end of an edge between two faces, at a chimney's or dormer's corner, two tiles can still reach into
 * each other; there the second is cut by the first.
 */
export function buildRoofTiles(cad: OcctKernel, { tiles, forms }: Pick<LooseTiles, "tiles" | "forms">): { bodies: ShapeHandle[]; of: number[] } {
  const bodies: ShapeHandle[] = [];
  const boxes: ReturnType<OcctKernel["getBoundingBox"]>[] = [];
  const add = (body: ShapeHandle | null) => (body === null ? -1 : (boxes.push(cad.getBoundingBox(body)), bodies.push(body) - 1));
  // The tiles of a face are cut from one whole tile.
  const whole = new Map<string, ShapeHandle>();
  const built = forms.map((form) => {
    const size = `${form.width}|${form.course}|${form.high}`;
    if (!whole.has(size)) whole.set(size, wholeTile(cad, form));
    return add(buildRoofTile(cad, form, whole.get(size)!));
  });
  const of = tiles.map(({ form }) => built[form]);
  /** Where a tile lies in the design, as a box. */
  const spans = tiles.map((tile, i) => {
    if (of[i] < 0) return null;
    const { xmin, xmax, ymin, ymax, zmin, zmax } = boxes[of[i]];
    const axes = frameOf(tile);
    return [0, 1, 2].map((k) => [[xmin, xmax], [ymin, ymax], [zmin, zmax]].reduce(([lo, hi], ends, axis) => {
      const [a, b] = ends.map((end) => end * axes[axis][k]);
      return [lo + Math.min(a, b), hi + Math.max(a, b)];
    }, [tile.at[k], tile.at[k]]));
  });
  const trims = new Map<string, number>();
  for (let j = 0; j < tiles.length; j += 1) for (let i = 0; i < j; i += 1) {
    const [p, q] = [spans[i], spans[j]];
    if (!p || !q || of[i] < 0 || of[j] < 0 || sameFace(tiles[i], tiles[j]) || p.some(([lo, hi], k) => lo >= q[k][1] || hi <= q[k][0])) continue;
    const [mine, other] = [frameOf(tiles[j]), frameOf(tiles[i])];
    const apart = tiles[i].at.map((value, k) => value - tiles[j].at[k]);
    const matrix = mine.flatMap((axis) => [...other.map((way) => dot(axis, way)), dot(axis, apart)]);
    const key = [of[i], of[j], ...matrix.map((value) => value.toFixed(4))].join();
    let now = trims.get(key);
    if (now === undefined) {
      const beside = cad.transform(bodies[of[i]], matrix);
      if (shared(cad, bodies[of[j]], beside) < 1e-4) now = of[j];
      else {
        const left = trimmed(cad, bodies[of[j]], (grow) => (grow ? cad.translate(beside, grow, grow, grow) : beside));
        now = add(left && printable(cad, left) ? left : null);
      }
      trims.set(key, now);
    }
    of[j] = now;
  }
  return { bodies, of };
}
