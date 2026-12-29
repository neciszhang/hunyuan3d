# Scene tools

Node 20.9+, Python 3.10+ for delivery checks, Blender 5.2 with Cycles for scene baking. Use --help for the installed commands. Paths in a JSON file resolve from its directory. Do not put credentials in JSON. The edition packages share the same commands.

## Source evidence

- provider capabilities reports local rules only. Native Pro 3.6 Normal is experimental. Acceptance of a request does not verify the inference version. asset trace job.json omits provider URLs and does not infer billing deductions. Old jobs may lack model data. For native Pro, add --request original.json to recover request metadata only when the expanded request hash matches exactly.
- asset refs versions.json selects the highest explicitly approved integer revision, verifies local SHA-256 digests, and stops if its files are missing or changed. Use {"requiredViews":["front","back"],"versions":[{"revision":2,"approved":true,"views":{"front":{"file":"a.png","sha256":"…"},"back":{"file":"b.png","sha256":"…"}}}]}.
- batch plan batch.json is offline. Example {"provider":"ai3d-pro","creditLimit":50,"jobs":[{"id":"cup","credits":45,"request":"pro.json","references":"versions.json","requiredViews":["front","back"]}]}. Each request uses native Pro PascalCase and distinct local images. Estimates are supplied by the caller. The optional references file binds the plan to approved hashes. No channel substitution.
- Only after authorization, batch run batch.json --out state --approve PLAN_SHA256 --confirm-spend submits sequentially. Reuse the exact state directory and plan to poll pending jobs. Each run returns at a pending job. Use download with each completed state JSON. A reservation without a confirmed task requires manual reconciliation. Never delete an uncertain reservation to retry. Estimates cannot enforce a provider-side price ceiling. Reported credits and invoice deductions are separate. TokenHub uses its independent hub commands.

## Offline production

- scene select selection.json verifies explicitly approved picks. Example {"assets":[{"id":"chair","pick":"v2","reason":"clearer silhouette","candidates":[{"version":"v2","approved":true,"file":"chair.glb","sha256":"…","materialClass":"fabric"}]}]}. Use output as assembly inputs. No automatic replacement.
- scene budget budget.json expects {"limit":100000,"assets":[{"id":"chair","triangles":180000,"instances":2,"area":8500,"priority":1.4,"min":3000}]}. Area is per-instance screen area. Priorities account for silhouette, motion and pattern sensitivity. Run asset reduce on uncompressed indexed float UV0 static GLBs. Targets count unique primitive triangles. Budget instances separately. Check withinBudget. Optional --allow-seam-collapse tries a second candidate only if needed. A relaxed candidate requires manual seam inspection. Neither mode transfers appearance or certifies topology.
- asset surface-audit reads a JSON checks list of uv, islands, contact or clearance regions in world coordinates. asset transfer uses a static high/low pair with NORMAL, AO or BASE_COLOR. See the paired skill for examples.
- scene bake recipe.json --out new-dir uses separate background Blender processes. Example {"input":"model.blend","objects":{"Chair":{"id":"chair","roughness":0.65},"Ball":{"id":"ball","emit":false}},"variants":["clay","color"],"motionPairs":[["Ball","Chair"]],"samples":24,"resolution":512,"supersample":1.5,"margin":32}. Names are exact. Both members are hidden from each other's bake. The frame defaults to 1. Set hide for overlays and keepLights for local lamps. Use direct Principled materials, active render UV, independent non-overlapping UV charts and packed textures. Static diffuse plus optional emission only. Do not use on final switched shaders. Author reflective, transparent and animated effects separately. The default clay style uses warm AgX, three area lights and luminance-preserving ivory. Override style.dark/light (RGBA), ambient, strength, target, lights (arrays of location, watts, size, RGB), exposure and look. Set per-object resolution, samples, roughness, emissionScale and emit. An optional --resume reuses only matching reports and verified files. Use a fresh output on changes.
- scene inspect analyzes decoded GLB data. scene compare compares mesh records, embedded images and animation channel data. It is not a full skin, shader or pose equivalence test. Use asset compare for exact static comparisons. scene compare-images accepts equally sized screenshots. scene score scores a human-authored rubric (--init creates one). scene audit validates collectible-scene-v1 and scene package creates a fresh ZIP with referenced files only.
- scene preview and scene benchmark use bundled playwright-core plus local Chrome and a local room runtime exposing window.__sceneState.ready. The 390x844 browser and requestAnimationFrame timings do not measure phone GPU performance.

## Lighting and motion (local, Blender 5.2)

Run one department with `scene lighting` or `scene animation`. Run both in one background Blender process with `scene direct`. Use a new directory. Paths in the job resolve beside the JSON. No cloud credentials are needed.

```json
{
  "input": "source.blend",
  "lighting": {
    "target": [0,0,1.5], "strength": 0.32, "exposure": 1, "keepLights": [],
    "lights": [[[-3,-4,7],260,5,[1,0.94,0.84]],[[4,-3,4],160,5,[0.91,0.95,1]],[[0,4,5],160,4,[1,0.94,0.84]]]
  },
  "animation": {
    "retime": [{"action":"Player","bone":"Notes","ease":0.2,"bias":-0.3,"clip":"Idle","node":"Notes"}]
  }
}
```

```sh
hunyuan3d scene direct job.json --out study
hunyuan3d scene sync-motion study/direction.json --input original.glb --out timed.glb
```

The copy study/scene.blend has a separate disk light collection. Each key/fill/rim row specifies position, watts, diameter and linear RGB. Existing lights are hidden from rendering unless explicitly kept. Use a World Background directly connected to Surface. Set `useSceneLights: true` in a clay bake recipe referencing the new scene to preserve its rig and exposure. Preserve the original for A/B reviews.

Each retime entry targets all keyed curves in a Blender Action or one pose bone. All users of that Action are affected. Normalized time t becomes t + (ease sin(2πt) + bias (1−cos(2πt))) / (2π). Magnitude must be positive and at most 0.85. For new pivot loops use e.g. `"animation":{"loops":[{"object":"Pivot","name":"Lift","frames":[1,31,61],"channels":{"location":[[0,0,0],[0,0,1],[0,0,0]]}}]}`. Use absolute local triples for location, scale and rotation_euler (radians). Export new loops from Blender.

Optional sync-motion applies retiming to all channels on the specified clip/node in the matching original self-contained uncompressed GLB. Requires unique nodes, independent linear samplers and full zero-based clip times matching Action duration. Use sampled matching tracks with no NLA time scaling. Inspect key poses since interpolated motion can differ. Do not reapply to an already retimed export. Compress and validate after syncing.

### Shared environments

Run `hunyuan3d scene environment init --out shared.json` without an asset, then `hunyuan3d scene environment audit shared.json`. A compatible host interpolates linear ambient, sun, rain and sky presets. Use `hunyuan3d scene environment preview http://127.0.0.1:8080/ --out shot.png` with a local viewer exposing window.__sceneState.ready.

For optional local lighting, run `hunyuan3d scene environment init scene.manifest.json --input source.blend --out job.json`. Fill in both emitter node names, Blender world positions, ranges and radii. Set moving to the animated mesh names and optionally set each lamp's height to a Z interval. Run `hunyuan3d scene environment bake job.json --out environment`. The evaluated UV0 meshes should use normalized UVs. RGB stores static visibility-weighted sun and two lamp responses. Copy the generated JSON object into a copy of the manifest as environment, change atlas to environment/light.png, then run `hunyuan3d scene environment audit scene.manifest.json` and package. Runtime support is required. The standard GLB remains unchanged.

## Local studio in 0.9

Use a collectible-scene-v1 baked-unlit manifest with embedded Meshopt or uncompressed image views, Python 3.10+, local Chrome and optional Blender. The runtime must implement clay-shader when enabled. PNG alpha is compared in decoded RGBA. Non-color data is never JPEG encoded. Opaque color JPEG re-encoding at the original resolution is opt-in.

```json
{
  "source": "source/scene.manifest.json",
  "baseline": "approved/scene.manifest.json",
  "reference": "design.png",
  "preset": "cream.json",
  "optimization": {"size":512,"quality":87,"targetBytes":4000000,"maxError":2,"maxLocalError":10}
}
```

Only source is required for an existing package. Keep paths relative to the project file. Optional inputs is a list of all additional file dependencies. Optional shaderTemplate points to a matching shader manifest for a legacy package. Optional preset is a flat shader settings object or the review-preset.json saved by the browser. Optional surfaces contains blend, regions (surface-audit JSON) and strict to reject contacts above each region's allowedHits. Provide budget in scene budget format for geometry allocation. Use an explicit trusted recipe to author Blender scenes and reduce only approved static assets. A recipe receives the project file and output directory as arguments and SCENE_ROUTE in the environment. It must create the declared source in a fresh staging area or idempotently resume it. Never use downloaded recipes without reviewing them. No recipe runs during planning.

```sh
hunyuan3d scene capabilities
hunyuan3d scene plan project.json
hunyuan3d scene build project.json --out run1
hunyuan3d scene resume project.json --out run1
hunyuan3d scene review run1
hunyuan3d scene optimize source/scene.manifest.json --out sizes --profile mobile --target-size 4MB
```

Pass the same --recipe path explicitly for plan/build/resume when applicable. A batch entry references a native batch plan. Supply project.references keyed by asset ID. Each approved image needs file, sha256, matching angle, verified true and origin design, supplement or model-render. The latter needs approvedReuse true. Each set defaults to three square views, configurable minViews of at least two. The CLI checks declared orientation and decoded duplicates. Inspect content and inferred views before authorization. No studio action performs cloud generation. Use batch run separately with exact authorization.

Run folders contain a runtime, a verified delivery.zip, review.json, QA data, texture reports and an unscored visual-score.json for evidence-backed review. Target sizes use decimal MB. The local server serves allowlisted resources on loopback. The Save button writes a separate review-preset.json. Point the next project's preset at this file after confirmation.

Use scene lock approved/scene.manifest.json --out baseline.lock.json. Set project.baseline to that manifest, lock to that lock file and allow to an object such as {"asset_004":["motion"]}. Use scene revise project.json --out run2 with the revised local source. Motion, mesh, material, texture and parts are separate keys in lowercase. Scene-wide keys belong under scene and can include camera or rendering. Locked revisions bypass recompression. The decoded checks cover named mesh records, joints, transforms, sampler data, core material fields and texture hashes. Inspect custom extensions separately.

For unlocked builds optimization.limits maps exact texture names to pixel limits. Optional feedback rows such as {"asset":"asset_004","issue":"texture-detail","note":"Preserve fabric detail"} protect all color maps of that asset. A failed visual threshold triggers one conservative repair from source. Selection compares the worst of color, clay and partial renders against the original on a 512 pixel grid using mean absolute sRGB channel differences and the worst 32 pixel tile. Quality limits take precedence over size. Design differences, sampled collisions and browser previews are diagnostics. They cannot establish subjective approval or device performance.

## Offline credit reports

```sh
hunyuan3d scene credits ./jobs ./pilots --details --out consumption.json
hunyuan3d scene credits ./jobs --session current
hunyuan3d scene credits ./jobs --since 2026-01-01T00:00:00+08:00 --until 2026-02-01T00:00:00+08:00
```

Provide one or more local state files or directories. Directory scans inspect JSON up to 16 MiB each and skip symlinks, Git directories and dependency folders. Check invalidJson and oversized before relying on completeness. All examples work offline. Output files must be new.

The report counts explicit nonnegative integer receipts for terminal jobs. It groups native AI3D and TokenHub separately, merges copies by provider and job ID, and uses a request ID for synchronous native conversion. Conflicting evidence stays out of totals. Unreported completions, uncertain submissions, rejections, failed jobs and in-progress work have separate counts. A failed task with an explicit reported amount contributes that amount. A zero receipt counts as reported. Estimates, asset traces, reused downloads and plan files contribute nothing. An unknown requested model stays unknown. No model execution, resource-pack deduction, cash cost or refund is inferred.

The CLI saves a hash of CODEX_THREAD_ID in new local job states when available. It is never sent to a generation endpoint. The session filter requires this environment variable, excludes unmarked history and reports it under unscoped. Use the exact historical job files or a documented time range for older runs. Timestamps select job creation in [since, until). Details use shortened hashes, with no raw IDs, URLs, paths or prompts.

In a studio project set "creditSources" to an array of state files or folders relative to project.json. Planning returns consumption separately from paidSubmissions. Build, revise and resume also write credits.json outside the delivery package. Refreshing this report does not submit or retry a job.
