import { fileURLToPath } from "node:url";
import type { ManifoldToplevel } from "manifold-3d";
import { OcctKernel, type ShapeHandle } from "occt-wasm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildRoofTiles } from "@/lib/cadRoofTile";
import { getManifoldRuntime, setManifoldAssetBase } from "@/lib/editorMeshCore";
import { normalizeSurfaceTexture, type SurfaceTextureSettings } from "@/lib/surfaceTexture";
import { LOOSE_TILES_MAX, looseTiles, type LooseTiles } from "@/lib/surfaceTextureLooseTiles";

/**
 * Loose roof tiles (Discussion #3132): slate, S-shaped tiles and beaver tails as one exact body per tile, on gable and
 * hip roofs, round chimneys and dormers; the kernel says whether they are sound and whether two lie in each other.
 */
type Vec3 = [number, number, number];
type Solid = ReturnType<ManifoldToplevel["Manifold"]["cube"]>;
let runtime: ManifoldToplevel, cad: OcctKernel;
beforeAll(async () => {
  setManifoldAssetBase(new URL("../../apps/web/public/", import.meta.url).href);
  runtime = await getManifoldRuntime();
  cad = await OcctKernel.init(fileURLToPath(new URL("../../node_modules/occt-wasm/dist/occt-wasm.wasm", import.meta.url)));
});
afterAll(() => cad[Symbol.dispose]());

const KINDS = ["slate", "sTile", "beaver"] as const;
const roof = (settings: Partial<SurfaceTextureSettings> = {}) => normalizeSurfaceTexture({ pattern: "roof", roofType: "slate", roofLoose: true, patternPart: true, spacing: 5, depth: 1.5, roofGap: 0.4, ...settings });
const hull = (points: Vec3[]) => runtime.Manifold.hull(points);
/** A roof `w` along x and `d` along z, `h` high, its ridge `r` long (w: a gable, less: hips, 0: a pyramid), from y 0 up. */
const roofBody = (w: number, d: number, h: number, r = w) => hull([[-w / 2, 0, -d / 2], [w / 2, 0, -d / 2], [w / 2, 0, d / 2], [-w / 2, 0, d / 2], [-r / 2, h, 0], [r / 2, h, 0]]);
const box = (x: number, y: number, z: number, at: Vec3) => runtime.Manifold.cube([x, y, z], true).translate(at);
/** A dormer with a gable of its own: its front at z, its walls down into the roof, its ridge level. */
const dormer = (x: number, z: number, w: number, wall: number, top: number) => hull([[x - w / 2, 0.5, 0], [x + w / 2, 0.5, 0], [x - w / 2, 0.5, z], [x + w / 2, 0.5, z], [x - w / 2, wall, 0], [x + w / 2, wall, 0], [x - w / 2, wall, z], [x + w / 2, wall, z], [x, top, 0], [x, top, z]]);

function positions(solid: Solid) {
  const { vertProperties, triVerts, numProp } = solid.getMesh();
  return Float64Array.from(Array.from(triVerts).flatMap((i) => [0, 1, 2].map((k) => vertProperties[i * numProp + k])));
}
/** Every tile built and put in its place. */
function placed(laid: LooseTiles) {
  const { bodies, of } = buildRoofTiles(cad, laid);
  return laid.tiles.flatMap(({ at, u, v, n }, i) => (of[i] < 0 ? [] : [cad.transform(bodies[of[i]], [u[0], n[0], -v[0], at[0], u[1], n[1], -v[1], at[1], u[2], n[2], -v[2], at[2]])]));
}
/** The most two tiles lie in each other, mm3; pairs that lie to each other as an earlier pair do are not worked out again. */
function worstOverlap(solids: ShapeHandle[]) {
  const boxes = solids.map((solid) => cad.getBoundingBox(solid)), sizes = solids.map((solid) => cad.getVolume(solid).toFixed(3));
  const seen = new Set<string>();
  let worst = 0;
  for (let i = 0; i < solids.length; i += 1) for (let j = i + 1; j < solids.length; j += 1) {
    const [p, q] = [boxes[i], boxes[j]];
    if (p.xmin >= q.xmax || q.xmin >= p.xmax || p.ymin >= q.ymax || q.ymin >= p.ymax || p.zmin >= q.zmax || q.zmin >= p.zmax) continue;
    const key = [sizes[i], sizes[j], ...[p.xmax - q.xmin, p.ymax - q.ymin, p.zmax - q.zmin, p.xmin - q.xmin, p.ymin - q.ymin, p.zmin - q.zmin].map((value) => value.toFixed(3))].join();
    if (seen.has(key)) continue;
    seen.add(key);
    worst = Math.max(worst, cad.getVolume(cad.common(solids[i], solids[j])));
  }
  return worst;
}

describe("loose roof tiles", () => {
  for (const roofType of KINDS) {
    const houses: [string, () => Solid][] = [
      ["a gable roof", () => roofBody(60, 40, 18)],
      ["a hip roof", () => roofBody(60, 40, 18, 24)],
      ["a roof with a chimney", () => roofBody(60, 40, 18).add(box(8, 30, 7, [9, 15, 9]))],
      ["a roof with a dormer", () => roofBody(60, 40, 18).add(dormer(-6, 15, 16, 9, 15))],
    ];
    for (const [name, make] of houses) it(`lays ${roofType} on ${name}: sound, none in another, none too small to print`, () => {
      const laid = looseTiles(runtime, positions(make()), roof({ roofType }));
      expect(laid.tooMany).toBe(false);
      const solids = placed(laid);
      expect(laid.count).toBeGreaterThan(80);
      expect(solids.every((solid) => cad.isValid(solid) && cad.getSubShapes(solid, "solid").length === 1)).toBe(true);
      expect(worstOverlap(solids)).toBeLessThan(1e-3);
      expect(Math.min(...solids.map((solid) => cad.getVolume(solid)))).toBeGreaterThan(0.1);
      cad.releaseAll();
    }, 60_000);
  }

  it("covers a roof so low that its ridge is no edge, and leaves a round one plain", () => {
    const low = looseTiles(runtime, positions(roofBody(60, 40, 4)), roof({ topFree: 0, roofType: "sTile" }));
    expect(low.curved).toBe(false);
    expect(new Set(low.tiles.filter(({ n }) => n[1] > 0.5).map(({ n }) => Math.sign(n[2])))).toEqual(new Set([1, -1]));
    const cone = looseTiles(runtime, positions(runtime.Manifold.cylinder(20, 20, 0, 48).rotate([-90, 0, 0])), roof());
    expect(cone).toMatchObject({ count: 0, curved: true });
  });

  it("gives slates of four thicknesses by the seed, and the others one", () => {
    const highs = (settings: Partial<SurfaceTextureSettings>) => looseTiles(runtime, positions(roofBody(60, 40, 18)), roof(settings));
    const list = (laid: LooseTiles) => laid.tiles.map(({ form }) => laid.forms[form].high.toFixed(3));
    expect(new Set(list(highs({}))).size).toBe(4);
    expect(list(highs({ seed: 2 }))).not.toEqual(list(highs({})));
    expect(new Set(list(highs({ roofType: "beaver" })))).toEqual(new Set(["1.500"]));
  });

  it("keeps tiles off where a part is glued on", () => {
    // In front of the slope, seen from the front: 10 mm wide and 7 mm high, from the body's middle.
    const region = { normal: [0, 0, 1] as Vec3, points: [[-5, -4], [5, -4], [5, 3], [-5, 3]] as [number, number][] };
    const within = (exceptRegions: SurfaceTextureSettings["exceptRegions"]) => {
      const laid = looseTiles(runtime, positions(roofBody(60, 40, 18)), roof({ exceptRegions }));
      const spot = cad.makeBoxFromCorners({ x: -4.5, y: 5.5, z: 0 }, { x: 4.5, y: 11.5, z: 40 });
      return placed(laid).reduce((sum, tile) => sum + cad.getVolume(cad.common(tile, spot)), 0);
    };
    expect(within([])).toBeGreaterThan(10);
    expect(within([region])).toBeLessThan(1e-3);
    cad.releaseAll();
  }, 60_000);

  it("says how many there would be instead of covering half a roof", () => {
    const laid = looseTiles(runtime, positions(roofBody(120, 80, 30)), roof({ roofType: "beaver" }));
    expect(laid).toMatchObject({ tooMany: true, tiles: [] });
    expect(laid.count).toBeGreaterThan(LOOSE_TILES_MAX.beaver);
  });
});
