// The image canvas MCP tools. They need no deps and no config: the work is local pixel work.

import { tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { COLOURS } from './scene.js'
import { imageCanvasCalibrate, imageCanvasDraw, imageCanvasGrid, imageCanvasRestore } from './image-canvas.js'

const WORKFLOW =
  'Workflow: image_canvas_grid (read pixels) → image_canvas_calibrate → image_canvas_draw → image_generate with the guide as `reference` → image_canvas_restore. '

export const IMAGE_CANVAS_GRID_DESCRIPTION =
  'Crop a photo and draw a grid on it, so you can read pixel coordinates by looking at the result. ' +
  'Thin yellow lines are every `step` pixels (default 50). Red lines with a label are every 250 pixels. ' +
  'The labels are pixel coordinates of the whole photo, not of the crop. The crop is scaled by `scale` (default 2). ' +
  'The photo is turned upright by its EXIF orientation first: all pixels in the image canvas tools are in that upright photo. ' +
  'Returns the path of a PNG: look at it. Measure the centreline of a post or edge, not its side. Labels need a system font. ' +
  WORKFLOW +
  'Paths are absolute. The PNG is written next to the photo.'

export const IMAGE_CANVAS_CALIBRATE_DESCRIPTION =
  'Find the camera of one photo, so that a to-scale 3D design can be drawn into it. ' +
  'Give two vertical edges (for example two posts) as [top, base] pixel pairs, and the real distance in metres between their bases on the ground. ' +
  "Give `originEdgePx`: a pixel on the ground edge that is the design's Y = 0. The design's X = 0 is the base of the first vertical. Z = 0 is the ground, Z is up, Y points away from the camera. " +
  "The focal length is read from the photo's EXIF (35 mm equivalent); if the photo has none, pass `focal35mm`. " +
  'Writes a calibration JSON next to the photo (`<photo>.calib.json`) and returns its path, the camera pitch, the camera height and the results of the optional `checks`: ' +
  '`widths` (a square column of known size: predicted against measured pixel width), `verticalBases` (a third vertical: its X distance from the first, against `expectedM`), `edgePoints` (points on one straight ground edge: the Y values must agree to about 5 cm). ' +
  '`occluders` are pixel polygons around things in front of the scene (posts, for example): draw and restore paste them back from the photo. ' +
  'Limits: one photo needs two vertical edges and one known distance on the ground. Plan positions come out accurate. Heights depend on the vertical vanishing point and are less reliable when the camera is near level. ' +
  'If a check is off, measure the pixels again before you go on. ' +
  WORKFLOW +
  'Paths are absolute.'

export const IMAGE_CANVAS_DRAW_DESCRIPTION =
  'Draw boxes and flat planes of a to-scale design into the photo as flat colour: the guide. Units are metres in the design frame of image_canvas_calibrate. ' +
  'A box gets 5 faces (top and four sides, no bottom); faces that look away are dropped; faces are cut at the camera and drawn far to near, horizontal planes first, with 3 px dark outlines. ' +
  'The occluders of the calibration are pasted back from the photo. ' +
  'Writes the guide PNG and an outline-only `.lines.png` next to it and returns both paths. Look at the lines over the photo before you go on: they must sit on the real edges. ' +
  `\`colour\` is a name (${Object.keys(COLOURS).join(', ')}) or [r, g, b]. Give each material, and each face direction you care about, its own flat colour (\`topColour\` sets a box top). ` +
  'Give `width` and `height` to get the size you will pass to image_generate (for example 1376 and 768): the guide is scaled to cover that size and cut at the centre. ' +
  'Limit: the drawing order assumes boxes that do not overlap. ' +
  'Then call image_generate with the guide as `reference` and the same width and height. A prompt that works: "Turn this colour guide into a realistic photo of <subject>. Keep every shape, edge and position exactly where it is drawn. <colour> blocks are <material, size, texture>. … Keep the <ground, posts, house, trees, sky> unchanged. Bright midday sun with natural shadows." ' +
  WORKFLOW +
  'Paths are absolute.'

export const IMAGE_CANVAS_RESTORE_DESCRIPTION =
  'Paste the real parts of the photo back over a rendered image. An image model changes the colours of parts that should stay as they are. ' +
  "The pasted parts are the calibration's occluders and, with `keepGround`, the ground that lies in a region of design coordinates (`xMin`, `xMax`, `yMin`, `yMax`, all optional, metres). " +
  'The render may be a different size from the photo if it is the guide scale-and-cut to that size (as image_canvas_draw does with width and height). The mask edge is blurred 2 px. ' +
  'Writes `<render>.restored.png` next to the render (or `out`) and returns its path. Look at it. ' +
  WORKFLOW +
  'Paths are absolute.'

const px = z.tuple([z.number(), z.number()])
const vec3 = z.tuple([z.number(), z.number(), z.number()])
const range = z.tuple([z.number(), z.number()])
const colour = z.union([z.string(), z.array(z.number()).length(3)])

const okJson = (obj: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(obj, null, 2) }] })

/** Run an operation; an error becomes the tool's error text. */
async function run<T>(fn: () => Promise<T>) {
  try {
    return okJson(await fn())
  } catch (err) {
    return { content: [{ type: 'text' as const, text: (err as Error).message }], isError: true }
  }
}

export function imageCanvasTools(): any[] {
  return [
    tool(
      'image_canvas_grid',
      IMAGE_CANVAS_GRID_DESCRIPTION,
      {
        photo: z.string().describe('Absolute path of the photo.'),
        box: z.tuple([z.number(), z.number(), z.number(), z.number()]).describe('[x0, y0, x1, y1] in photo pixels.'),
        step: z.number().int().optional().describe('Pixels between grid lines. Default 50.'),
        scale: z.number().optional().describe('Zoom of the crop. Default 2.')
      },
      (args) => run(() => imageCanvasGrid(args))
    ),
    tool(
      'image_canvas_calibrate',
      IMAGE_CANVAS_CALIBRATE_DESCRIPTION,
      {
        photo: z.string().describe('Absolute path of the photo.'),
        focal35mm: z.number().optional().describe('35 mm equivalent focal length. Default: from the EXIF.'),
        verticals: z
          .tuple([z.tuple([px, px]), z.tuple([px, px])])
          .describe('[[top, base], [top, base]] pixels of two vertical edges.'),
        baseDistanceM: z.number().describe('Metres between the two bases, on the ground.'),
        originEdgePx: px.describe('A pixel on the ground edge where design Y = 0.'),
        occluders: z.array(z.array(px)).optional().describe('Pixel polygons around objects in front of the scene.'),
        checks: z
          .object({
            widths: z.array(z.object({ basePx: px, sizeM: z.number(), measuredPx: z.number() })).optional(),
            verticalBases: z.array(z.object({ basePx: px, expectedM: z.number().optional() })).optional(),
            edgePoints: z.array(px).optional()
          })
          .optional()
          .describe('Extra checks.'),
        out: z.string().optional().describe('Absolute path of the calibration JSON. Default: next to the photo.')
      },
      (args) => run(() => imageCanvasCalibrate(args))
    ),
    tool(
      'image_canvas_draw',
      IMAGE_CANVAS_DRAW_DESCRIPTION,
      {
        calibration: z.string().describe('Absolute path of the calibration JSON.'),
        boxes: z
          .array(z.object({ x: range, y: range, z: range, colour, topColour: colour.optional() }))
          .describe('Boxes in design metres: x, y and z as [min, max].'),
        planes: z
          .array(z.object({ points: z.tuple([vec3, vec3, vec3, vec3]), colour }))
          .describe('Flat quads in design metres.'),
        width: z.number().int().optional().describe("Output width. Default: the photo's."),
        height: z.number().int().optional().describe("Output height. Default: the photo's."),
        out: z.string().optional().describe('Absolute path of the guide PNG. Default: next to the photo.')
      },
      (args) => run(() => imageCanvasDraw(args))
    ),
    tool(
      'image_canvas_restore',
      IMAGE_CANVAS_RESTORE_DESCRIPTION,
      {
        render: z.string().describe('Absolute path of the rendered image.'),
        calibration: z.string().describe('Absolute path of the calibration JSON.'),
        keepGround: z
          .object({
            xMin: z.number().optional(),
            xMax: z.number().optional(),
            yMin: z.number().optional(),
            yMax: z.number().optional()
          })
          .optional()
          .describe('Ground region (design metres) to take from the photo.'),
        out: z.string().optional().describe('Absolute path of the PNG. Default: next to the render.')
      },
      (args) => run(() => imageCanvasRestore(args))
    )
  ]
}
