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
- `testing/synthetic-site.ts` — the synthetic room (Y-up metres or Z-up mm) used by the tests.

## Site folder

- `site.json` — `name`, `version`, `units` (`m`|`mm`), `up` (`y`|`z`), `sources` (`[{tag, meaning}]`, in rank order), `anchorSources` (tags allowed to fix a camera), `anchorMaxSigma`, `groundZ`, optional `camera` (`heightRange`, `pitchRange`, `rollRange`) and `gates` (`rmsPx` 20, `minCorrespondences` 8, `minDof` 10, `residualFactor` 3, `seHeight` 0.05 m, `sePosition` 0.10 m, `depthSpread` 1.5, `runnerUpRatio` 1.3, `pixelSigmaPx` 3, `huberPx` 10). Length values in `gates` and `anchorMaxSigma` are in site units; the defaults are 0.05 m and 0.10 m.
- `anchors.json` — `[{id, position, source, sigma, kind: point|vertical|ground, heightAbove?}]`. Every anchor carries its own `sigma`; the engine has no sigma defaults by tag.
- `ground.json` — spots `[{x, y, z, source, sigma}]`.
- `lenses.json` — `[{make, model, focalEquiv, focalPx, widthPx, k1, sigmaFocalFraction, sigmaK1}]`.
- `photos.json` — `{<id>: {image, sizePx: [w, h], exif: {make, model, focalEquiv}, prior?: {position, yawDeg, pitchDeg}, camera?, registration?}}`.
- Correspondence file: `{correspondences: [{anchor, pixel, top?, freeHeight?, shift?}]}`, or `{candidates: [{label, correspondences}]}` when a label is ambiguous. The engine fits each candidate, keeps the lowest RMS and reports the runner-up.

## Model and gates

- Unknowns: 8 camera values (focal is held at the prior with `--fix-focal`) plus free heights and shifts. A weak prior pulls focal and k1 to the lens prior; priors do not count as equations.
- Free values: `top` (a pixel for the top of a `vertical` anchor; one free height), `freeHeight` on a `ground` anchor (±5 m), `shift: {x?, y?, z?}` (a named shared offset, ±3 m, along site axes). An anchor that is not eligible (source not in `anchorSources`, or sigma above `anchorMaxSigma`) may be used only when every axis it fixes is released by a shift.
- Gates: RMS, correspondence count, degrees of freedom, outlier (residual over 3× the median, the median floored at 1 px), standard error of camera height and position, depth spread (farthest ÷ nearest anchor), runner-up margin. Anchor sigma enters the fit as pixel noise: each observation has `σᵢ² = σpx² + (f·σanchor/depth)²` (the anchor sigma projected at its depth, `f` and depth from the fitted camera; a `top` uses its anchor's sigma, a ground anchor the same sigma for its horizontal position; an ineligible anchor, used only through shifts, counts as `σanchor = 0`) and its residual pair is weighted by `wᵢ = σpx/σᵢ` in the cost (Huber applies to the weighted length) and in the Jacobian `J`. The weights are held fixed in a fit: fit with equal weights, then refit twice with the weights of the camera found. The standard error is `s²(JᵀJ)⁻¹` with `s² = max(rssw/dof, σpx²)`, `rssw` the sum of the weighted squared residuals. The RMS and the per-point residuals stay in raw pixels, so the RMS and outlier gates do not see the anchor sigma; the standard-error gates do. A gate failing makes the result `ok: false` and drops the camera.
- Do not tune a gate to pass a photo. Add anchors, nearer or further points, or a better lens profile, or accept the refusal.

## Gotchas

- A frontal plane (all anchors at one depth) can fit at a low RMS and still leave height, distance and focal tied together. The standard-error and depth-spread gates exist for that.
- The start search runs a coarse grid of positions and headings, a short fit from the best 24, and a full fit from the best 3. A photo with a `prior` starts from it at the prior heading ±{0, 20, 40, 70}°.
- Camera height is measured above the ground surface under the camera, not above `groundZ`.
- `registrations/<photo>.json` holds the projected anchors with their residuals. This package loads no geometry yet.
- Not built yet: sigma defaults by source tag, lens profile proposals from agreeing photos, the crop re-check of failed points.
