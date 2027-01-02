import { withArchPartRegions } from "@/lib/archPartWall";
import { cadShapeFromSketchProfile, cadShapesFromRoofTiles } from "@/lib/editorSketchCad";
import { looseBricksOffThread, looseTilesOffThread, rejectOnAbort, wholeOnThePage } from "@/lib/geometryWorker";
import type { SurfaceTextureSettings } from "@/lib/surfaceTexture";
import { LOOSE_BRICK_NAME, LOOSE_PLASTER_NAME, type LooseBrick, type LooseBricks, type Vec3 } from "@/lib/surfaceTextureLooseBricks";
import { LOOSE_TILE_NAME, looseTileKind } from "@/lib/surfaceTextureLooseTiles";
import { looseBrickColors, looseBricksBundle, surfacePatternColor, surfaceTextureInputAsync } from "@/lib/surfaceTextureShape";
import type { SketchProfile, WorkplaneShape } from "@/types/layerling";

/** A brick cut along a gable or a window's round top, as the exact body a sketch of its outline makes. */
export async function extrudedBrick(outline: [number, number][][], height: number, signal?: AbortSignal) {
  const points: SketchProfile["points"] = [];
  const segments: SketchProfile["segments"] = [];
  outline.forEach((ring, loop) => ring.forEach(([x, z], index) => {
    points.push({ id: `brick-${loop}-${index}`, x, z });
    segments.push({ id: `brick-${loop}-s${index}`, startId: `brick-${loop}-${index}`, endId: `brick-${loop}-${(index + 1) % ring.length}`, kind: "line" });
  }));
  return cadShapeFromSketchProfile({ points, segments }, height, null, signal);
}

/** The settings' roof tiles on a body (see surfaceTextureLooseTiles.ts), built and where they lie: none when they would be `tooMany`. */
async function builtTiles(positions: Float64Array, settings: SurfaceTextureSettings, signal?: AbortSignal): Promise<LooseBricks & { count: number }> {
  const laid = await looseTilesOffThread(positions, settings, signal);
  const bodies = laid.tiles.length ? await cadShapesFromRoofTiles(laid, signal) : [];
  const bricks = laid.tiles.flatMap(({ at, u, v, n }, index): LooseBrick[] => {
    const body = bodies[index];
    if (!body) return [];
    const middle = body.elevation! + body.height / 2;
    return [{ center: [0, 1, 2].map((k) => at[k] + body.x * u[k] + middle * n[k] - body.z * v[k]) as Vec3, u, v, n, size: [body.width!, body.depth!, body.height], body }];
  });
  return { bricks, count: laid.tooMany ? laid.count : bricks.length, curved: laid.curved, tooMany: laid.tooMany, plaster: null };
}

/**
 * `source` with loose bricks or roof tiles on it (see surfaceTextureLooseBricks.ts), in the colour the settings ask for, else the one
 * the bricks of `previous` had. The building parts among `shapes` keep the bricks away from where they sit. `made` is
 * null when no face gets one, or when they would be `tooMany`; of tiles `count` says then how many.
 */
export async function bodyWithLooseBricks(source: WorkplaneShape, previous: WorkplaneShape, settings: SurfaceTextureSettings, shapes: readonly WorkplaneShape[], signal?: AbortSignal) {
  const positions = await rejectOnAbort(wholeOnThePage(() => surfaceTextureInputAsync(source), signal), signal);
  const tiles = looseTileKind(settings);
  const laid: LooseBricks & { count?: number } = tiles
    ? await builtTiles(positions, withArchPartRegions(settings, previous, shapes, positions), signal)
    : await looseBricksOffThread(positions, withArchPartRegions(settings, previous, shapes, positions), signal);
  const { bricks, curved, tooMany, plaster } = laid;
  const before = looseBrickColors(previous);
  const color = settings.patternColor || before.brick || surfacePatternColor(settings, source.color);
  // The plaster starts in the wall's own colour, as the mortar.
  const coat = plaster && { positions: plaster, color: before.plaster ?? source.color, name: LOOSE_PLASTER_NAME };
  const made = await looseBricksBundle(source, bricks, settings, { color, name: tiles ? LOOSE_TILE_NAME : LOOSE_BRICK_NAME }, coat, (outline, height) => extrudedBrick(outline, height, signal));
  return { made, count: laid.count ?? bricks.length, plaster: Boolean(plaster), curved, tooMany };
}
