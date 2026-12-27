# @sovereign/site-model

A generic photo registration engine. It takes a site folder (anchors with known positions, ground spots, lens profiles, photos) and pixel correspondences, and solves the camera of a photo: position, yaw, pitch, roll, focal length, one radial term `k1`. It refuses a result that fails a gate. It has no site assumptions: units, up axis, source tags, rank, anchor sources and gate values come from the site's `site.json`. `guard.test.ts` searches the engine sources for words that belong to one place and fails on them. Tests use synthetic rooms only; the repo is public, so keep real site data out.

## Build and test

- `pnpm --filter @sovereign/site-model build` (tsdown, entries `index` and `cli`). `dist/cli.js` is the `site-model` bin. Another repo runs the CLI from `dist`, so rebuild after a change to runtime code.
- `pnpm --filter @sovereign/site-model test` runs the package tests through the root vitest config. `pnpm --filter @sovereign/site-model check` type-checks. Imports use `.js` suffixes.
- No npm dependencies: the Levenberg–Marquardt solver, the linear algebra and the Delaunay interpolation are in `src/`.

## Layout

- `frame.ts` — site units and axes to the engine frame (metres, right-handed, Z up). Site Y-up maps `[x, y, z] → [x, -z, y]`.
- `camera.ts` — projection. At zero yaw the camera looks along +Y. Positive yaw turns left, positive pitch looks up. `u = x/y`, `v = -z/y`, `s = 1 + k1(u²+v²)`, pixel = centre + f·(u·s, v·s). The principal point is the image centre.
- `lens.ts` — lens prior: a profile from `lenses.json` chosen by EXIF make, model (case-insensitive) and `focalEquiv` (within 0.5); else the EXIF focal (20 % sigma, k1 = 0); else a 60° field of view (50 % sigma). EXIF focal in pixels is `focalEquiv / 43.27 × hypot(w, 0.75 w)`, the formula of the image-canvas camera.
- `ground.ts` — Delaunay (Bowyer–Watson) surface, linear interpolation, nearest spot outside the hull, plane at `groundZ` with no spots.
- `site.ts` — `loadSite(dir)`. Errors throw `SiteError` that names the file. Optional files load as empty.
- `solver.ts` — Levenberg–Marquardt with a Huber loss, box projection, central-difference Jacobian.
- `register.ts` — the model, the gates, the standard errors, `reprojection`.
- `cli.ts` — `site-model register --site <dir> --photo <id> --correspondences <file> [--fix-focal] [--save]`. Exit 0 registered, 2 refused by a gate (JSON with residuals and reasons, no camera), 1 bad input. `--save` writes the camera and registration into `photos.json` and `registrations/<photo>.json`, only when registered.
- `ledger.ts` — the observation ledger: record validation (`parseLedger`), the pure rules (`difference`, `agrees`, `combine`, `rankAtOrAbove`, `decide`), the replay (`ledgerState`, accepted value per item field, open conflicts), `appendObservation`, `listConflicts`. See "Ledger".
- `errors.ts` — `SiteError`, apart so the loader and the ledger share it without an import cycle.
- `cli.ts` also has `observe add --site <dir> --file <obs.json>` and `observe list --site <dir> [--conflicts]` (see "Ledger").
- `png.ts` — PNG writer (`encodePng`, 8 or 16 bit, `node:zlib`). `gltf.ts` — GLB and `.gltf` parser in plain code. `geometry.ts` — `loadScene(site)`: glTF files and primitives to one triangle `Scene`. `raster.ts` — `rasterise`. `render.ts` — `renderScene`, `renderSite`, `parseSize`. See "Render".
- `cli.ts` also has `render --site <dir> --photo <id> --size <w>x<h> --out <dir>` (`--size` defaults to the photo size).
- `testing/synthetic-site.ts` — the synthetic room (Y-up metres or Z-up mm) used by the tests. `testing/glb-builder.ts`, `png-decode.ts`, `scene-builders.ts` — test helpers (a GLB writer, a PNG reader, a ray tracer to compare the rasteriser with). `testing/golden/room-ids.json` — the golden `ids.json` of the room; `UPDATE_GOLDEN=1` rewrites it.

## Site folder

- `site.json` — `name`, `version`, `units` (`m`|`mm`), `up` (`y`|`z`), `sources` (`[{tag, meaning}]`, in rank order), `anchorSources` (tags allowed to fix a camera), `anchorMaxSigma`, `groundZ`, optional `camera` (`heightRange`, `pitchRange`, `rollRange`) and `gates` (`rmsPx` 20, `minCorrespondences` 8, `minDof` 10, `residualFactor` 3, `seHeight` 0.05 m, `sePosition` 0.10 m, `depthSpread` 1.5, `runnerUpRatio` 1.3, `pixelSigmaPx` 3, `huberPx` 10). Length values in `gates` and `anchorMaxSigma` are in site units; the defaults are 0.05 m and 0.10 m.
- `anchors.json` — `[{id, position, source, sigma, kind: point|vertical|ground, heightAbove?}]`. Every anchor carries its own `sigma`; the engine has no sigma defaults by tag.
- `site.json` also takes `photoSources` (the source tags that are read off a photo; the only place that says which tags combine; each must be in `sources`; default none) and `newItemMaxSigma` (site units; default 500 mm or 0.5 m).
- `ledger.json` — `[{id, item, field, value, source, sigma, photo, by, date, state, method, note?, resolves?}]`, append-only.
- `ground.json` — spots `[{x, y, z, source, sigma}]`.
- `lenses.json` — `[{make, model, focalEquiv, focalPx, widthPx, k1, sigmaFocalFraction, sigmaK1}]`.
- `photos.json` — `{<id>: {image, sizePx: [w, h], exif: {make, model, focalEquiv}, prior?: {position, yawDeg, pitchDeg}, camera?, registration?}}`.
- Correspondence file: `{correspondences: [{anchor, pixel, top?, freeHeight?, shift?}]}`, or `{candidates: [{label, correspondences}]}` when a label is ambiguous. The engine fits each candidate, keeps the lowest RMS and reports the runner-up.

## Ledger

- Values and sigmas are in the site's units; the ledger is not converted to the engine frame. `value` is a number or a list of numbers (a position, a size), or null for an image-space record. `id` is `<date>-<running number>`, the number running per date.
- The accepted value of each `(item, field)` is not stored. `ledgerState(site)` derives it by replaying the records in order. Each record's own `state` is history: replay keeps `rejected` and recomputes every other state, so `state` in the file never changes what the accepted value is.
- Rules (`decide`), for one observation against the accepted value: no accepted value → `accepted` when sigma ≤ `newItemMaxSigma`, else `rejected`. `|difference| ≤ 3 sqrt(σA² + σB²)` (Euclidean distance for a list) → `supporting`; when both sources are in `photoSources`, the accepted value becomes the inverse-variance mean and the sigma drops. Otherwise the observation replaces the accepted value when its source ranks at or above the accepted value's source (list order of `sources`, highest first; one source ranks at or above itself), else a `conflict` opens and the accepted value stays. A tag the manifest does not list is an error. The rank, the photo tags and the sigma limit come only from the manifest; `ledger.test.ts` runs the same observations under two rank lists and gets different outcomes.
- A person's decision is a new record with `resolves: <id of the conflict record>`. It needs a value, closes that conflict and sets the accepted value, whatever its source (outcome `resolved`). A conflict closes only this way: a later higher-ranked replacement leaves it open, and the item stays flagged until a person decides. A `resolves` that names no open conflict of the same item and field is an error.
- An image-space record (value null, method `image-space`) is stored, never accepted; its state is `supporting` (the four states have no better fit).
- `appendObservation(site, input)` fills `id`, `state` and (absent) `date`, applies the rules, and appends the record by text: every earlier byte of `ledger.json` stays, whatever its layout. It writes nothing when a check fails. The caller may give `state: "rejected"` (a person discarding a record); no other state is taken. A value of another size than the accepted one is an error.
- `observe add` prints `{state, record, accepted}` where `state` is the outcome: `accepted` (new item), `supporting`, `replaced`, `conflict`, `resolved`, `rejected` or `image-space`. Exit 0 for each. `observe list` prints `{observations, accepted, conflicts}`; with `--conflicts` only `{conflicts}`.
- `listConflicts` gives each open conflict: item, field, both values with source and sigma, the distance, and for a 3-value field with a registered camera for the photo (the conflict record's photo, else the accepted value's) both projected pixels in `projected` (null = behind the camera), in the photo's own pixels. The caller draws them on the photo: the engine has no image decoder. The engine never calls the Forge or any outside system; the caller opens the decision. It writes nothing into the site folder except `ledger.json` and `registrations/`.
- The engine does not check that an `item` exists in the anchors or the geometry: it reads no geometry.

## Model and gates

- Unknowns: 8 camera values (focal is held at the prior with `--fix-focal`) plus free heights and shifts. A weak prior pulls focal and k1 to the lens prior; priors do not count as equations.
- Free values: `top` (a pixel for the top of a `vertical` anchor; one free height), `freeHeight` on a `ground` anchor (±5 m), `shift: {x?, y?, z?}` (a named shared offset, ±3 m, along site axes). An anchor that is not eligible (source not in `anchorSources`, or sigma above `anchorMaxSigma`) may be used only when every axis it fixes is released by a shift.
- Gates: RMS, correspondence count, degrees of freedom, outlier (residual over 3× the median, the median floored at 1 px), standard error of camera height and position, depth spread (farthest ÷ nearest anchor), runner-up margin. Anchor sigma enters the fit as pixel noise: each observation has `σᵢ² = σpx² + (f·σanchor/depth)²` (the anchor sigma projected at its depth, `f` and depth from the fitted camera; a `top` uses its anchor's sigma, a ground anchor the same sigma for its horizontal position; an ineligible anchor, used only through shifts, counts as `σanchor = 0`) and its residual pair is weighted by `wᵢ = σpx/σᵢ` in the cost (Huber applies to the weighted length) and in the Jacobian `J`. The weights are held fixed in a fit: fit with equal weights, then refit twice with the weights of the camera found. The standard error is `s²(JᵀJ)⁻¹` with `s² = max(rssw/dof, σpx²)`, `rssw` the sum of the weighted squared residuals. The RMS and the per-point residuals stay in raw pixels, so the RMS and outlier gates do not see the anchor sigma; the standard-error gates do. A gate failing makes the result `ok: false` and drops the camera.
- Do not tune a gate to pass a photo. Add anchors, nearer or further points, or a better lens profile, or accept the refusal.

## Render

`render` draws the site geometry from a registered camera, so a person or a model can compare the guide with the photo. The camera comes from the photo's `camera` record in `photos.json`; a photo with none is an error.

- Geometry: `geometry/*.glb`, `geometry/*.gltf` and `geometry/primitives.json` (all optional). **glTF is always Y-up metres, whatever the site `up` says** (glTF 2.0 fixes this). The loader maps glTF `(x, y, z)` to the engine frame `[x, -z, y]` for every site. A file with `asset.extras.units` other than `m`, or `asset.extras.up` other than `y`, is a `SiteError` that names the file. `baseColorFactor` is linear; the loader converts it to sRGB bytes (default grey 204).
- Object ids: the node name. An unnamed mesh node takes the nearest named ancestor, else `<file>#node<index>`. A duplicate id is a `SiteError` that names the files.
- `replaces`: a primitive field or `node.extras.replaces` (a list of ids). An object is hidden when its id, or the name of any ancestor node, is in the list. `ids.json` lists `replaced` and `unmatchedReplaces` (ids that matched nothing), both sorted.
- Primitives: `shape` (or `kind`) is `box`, `cylinder` or `prism`. The horizontal pair is `(x, y)` for a Z-up site and `(x, z)` for a Y-up site; `z` is the range along the site up axis; `rotationDeg` turns counter-clockwise seen from above. A cylinder has 32 segments. A prism cap is ear-clipped. Colour: `material`, then manifest `materials` (`name → #rrggbb`), then a glTF material of that name, then `kind` in `materials`, then grey 204.
- Projection: only `projectCameraPoint` in `camera.ts`. The rasteriser clips each triangle in camera space against the near plane (0.01) and the four side planes **before** the `k1` distortion is applied, so a triangle that starts behind the camera cannot fold over the horizon. With `k1 ≠ 0` it then splits a triangle into four until the projected edges are within 0.1 px of straight (depth 6 at most). Fill: edge functions at pixel centres, both windings, 1/z interpolation, strict-nearer depth test; with `k1 ≠ 0` the inside test has 0.1 px of slack, because T-junctions between differently split neighbours leave one-pixel holes.
- The image is drawn at the output size with focal × `max(W/w, H/h)` (a centre crop to cover). Outputs in `--out`: `guide.png` (RGBA flat colours, alpha 0 where nothing is drawn), `depth.png` (16-bit grey, z-depth along the view axis in site units, 0 = nothing; the scale is 0.001 for metres or 1 for millimetres, times 10 until the largest depth fits 65535), `ids.png` (RGB, one FNV-1a 24-bit colour per object, probed on a clash, never black), `lines.png` (black RGBA edge lines where a 4-neighbour is another object and this pixel is not farther), `ids.json` (`version`, `photo`, `size`, `background`, `depth {unit, scale, none, kind}`, `objects [{id, colour, pixels, bbox}]` only for objects with pixels, sorted by id, `colours`, `replaced`, `unmatchedReplaces`), `camera.json`.
- The CLI prints `{photo, size, objects, files}`. Bad input is a `SiteError`, exit 1.
- Tests use synthetic rooms. The rasteriser is checked against a ray tracer, pixel for pixel away from edges, with `k1` of 0 and ±0.1.

## Gotchas

- A frontal plane (all anchors at one depth) can fit at a low RMS and still leave height, distance and focal tied together. The standard-error and depth-spread gates exist for that.
- The start search runs a coarse grid of positions and headings, a short fit from the best 24, and a full fit from the best 3. A photo with a `prior` starts from it at the prior heading ±{0, 20, 40, 70}°.
- Camera height is measured above the ground surface under the camera, not above `groundZ`.
- `registrations/<photo>.json` holds the projected anchors with their residuals. Registration reads no geometry; only `render` does.
- Not built yet: the observe step that computes positions from pixels (triangulation), sigma defaults by source tag, lens profile proposals from agreeing photos, the crop re-check of failed points.
