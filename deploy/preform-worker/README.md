# Private PreForm build worker on Render

This deploys PreFormServer and the scan app's build worker together in a **new private service**. The existing scan app keeps its Node deployment, database, URL and printing setup. Its local PreForm path remains the default when `PREFORM_EXECUTION_MODE` is unset or `local`.

The worker downloads the model files it needs from Google Drive into its own storage. PreFormServer reads and writes those local files. There is no FUSE mount, shared disk between Render services, or copy of the scan app's SQLite database in this image.

## Component review before packing

**Prepare new builds** and queued-work top-ups first ask the operator how many of each sub-SKU need printing, from zero to the requested quantity. The review groups components by top-level SKU and shows quantities, main pick locations and any overstock/secondary locations for both parent and children. Children start checked unless they have a recorded overstock location; top-level model files remain automatic. Confirmed print quantities are saved against those queue entries before file/orientation work, so retries and returning the same entries for another build restore their choices. A new queue entry for the same SKU starts fresh. Changing the original requested quantities or component structure invalidates the old choices. The same confirmed selection is checked before starting the durable build task.

Original child requirements stay recorded in the source snapshot, alongside the chosen `preformBuildQuantity` and `preformBuildExcluded` flag. Geometry, packing plans, repacks, missing-part recovery and put-away use the chosen print quantity. Zero-quantity children are omitted from file/orientation requirements and put-away choices, and the print queue labels them **Not in build**. Returning a project keeps its original requirements and saved per-entry print choices for another review. Deploy the matching worker update before using reduced quantities remotely; the client requires component-selection capability version 2 before submitting those jobs.

Component quantities use the note on the component's PL cell in its immediate parent's sheet row. For example, `2PCS` requests two lips per parent, combined with any explicit PL quantity. The app refreshes matching outstanding, unreserved queue requirements before review when sheet notes were loaded successfully. Saved builds and running tasks retain their source quantities.

Custom uploads use their exact Google Drive file ID throughout file checks, orientation, downloads and build summaries. They never expand a matching catalogue SKU's components or inherit its quantities, even when names match. Download filenames include the Drive ID hash to keep different same-name models separate. Remote custom jobs require worker capability `customFileIsolation: 1`; update the worker before enabling those jobs. A saved build affected by an older same-name download collision must be returned to the queue and prepared again: repacking retains the existing downloaded geometry.

`SHOW PICK = No` skips a catalogue SKU's own model, missing-file warning and orientation requirement while retaining its printable sub-SKUs. Blank or Yes keeps the own-file requirement. Current sheet flags refresh queued cards and pending missing-file recovery, including old orientation requests; saved packed geometry is preserved. Rebuilding a project with only obsolete No-file warnings clears those warnings without opening PreForm. Custom uploads always require their exact uploaded file, and FDM behavior is unchanged. Remote jobs carrying these exclusions require worker capability `modelFileEligibility: 1`; deploy the worker before the app.

Automatic preparation pools CAGE parts by SKU across the whole project, independently of individual adapter bodies and their four-printer family windows. One adapter spilling into another build does not request a new small cage for its components. The complete SKU cohort is offered together when candidate limits allow; larger cohorts use balanced bounded batches. Native caging still labels each cage with its actual SKU/count, uses 1.5 mm internal spacing and retains saved tilt. A batch crowded out by earlier cages is deferred intact to a fresh build, where native fit can determine whether it genuinely needs splitting. Queued and overstock purposes, different file revisions and custom-file identities stay separate; quantities and source-card contributions are unchanged. Repack an existing unreleased project to adopt the new pooling policy.

## Image and process startup

Build from the repository root with `deploy/preform-worker/Dockerfile`. The Dockerfile pins the official Formlabs Linux/amd64 image and the same Node 20.19.6 runtime currently used by the repository:

- PreFormServer: `formlabs/preform-server@sha256:7e06d2431b446bbc29dc02c13b961a8e98d340af16b962077a0ec52022d19185`.
- Node builder: `node:20.19.6-bookworm-slim@sha256:2b082e775b783759418ee22c67644b5fe4a1660138f99b27c0f44b3c5818ed70`.

Both image digests were read from the public Docker registry on 14 December 2026. The Formlabs entrypoint was inspected from image metadata; `entrypoint.sh` retains its `/opt/setup-virtual-xorg-display.sh` virtual-display setup.

The entrypoint removes stale display-99 Xvfb lock/socket files left by a container restart, then gives the official virtual-display setup 30 seconds to succeed. The supervisor starts PreFormServer on port 3010, waits for a successful `GET /v1/`, and then starts `backend/preformWorkerServer.js` on port 10000. If either process exits, it stops the other and exits with a failure so Render can replace the container. SIGTERM/SIGINT stop both processes cleanly. PreForm's own in-memory scenes do not survive a restart; durable jobs and saved FORM files belong on the worker's persistent disk.

The container's worker always uses its local PreFormServer. Do not set `PREFORM_EXECUTION_MODE=remote` inside this service.

## Render service

`render.example.yaml` contains only the new worker. Review its region before applying it: the worker and the existing app must be in the same Render workspace and region for private networking.

Use:

- Service type: **Private Service**, runtime Docker.
- Repository root as Docker context.
- Dockerfile: `deploy/preform-worker/Dockerfile`.
- One instance, with a persistent disk mounted at `/var/data/preform-worker`.
- The example starts with 4 CPU / 8 GB (`4c-8g`) and a 20 GB disk. Production was increased to 4 CPU / 16 GB (`4c-16g`) on 14 December after Render confirmed an out-of-memory kill during a full-queue pack on the 8 GB instance. Size future changes from representative packing workloads. These are paid resources; the example does not create them by itself.
- Automatic deployments off while testing and during the initial cutover. Finish active packing before redeploying.

The container defines a Docker health check against `/healthz`. Render private services do not use the Blueprint `healthCheckPath` field; that field is for web services. Verify readiness through the worker's internal address before enabling remote mode on the app.

Keep the **entire service private**. The raw PreForm API on port 3010 has no authentication and listens on the container's interfaces. `EXPOSE 10000` is metadata, not a firewall. The worker API on port 10000 uses the shared worker token; it is the address the scan app should use.

## Secrets and Drive access

Set the following worker values through Render's environment/secrets UI or API:

| Variable | Value |
| --- | --- |
| `PREFORM_WORKER_TOKEN` | The shared secret used only by the app and worker. The Blueprint can generate it. |
| `GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON` | The existing app service account's JSON credentials. Raw JSON or the base64 form accepted by the existing Drive client can be used. |
| `PORT` | `10000` |
| `PREFORM_WORKER_DATA_DIR` | `/var/data/preform-worker` |
| `PREFORM_EXECUTION_MODE` | `local` |

The Dockerfile also sets `PREFORM_ENV_DATA_DIRECTORY=/var/data/preform-worker/preform-state`, keeps PreForm logs concise, and disables PreFormServer telemetry. `PREFORM_SCENE_CACHE_SIZE` defaults to 10000, matching the current multi-scene workflow; the server releases unused scenes as operations finish. `PREFORM_STARTUP_TIMEOUT_MS` defaults to 180000.

The service account must be able to read the configured model library folders and the Shared Drive Print Queue Uploads folder. Reusing the already shared account avoids adding another Drive identity. Output builds are stored on the worker disk and served through the app; writing them into Drive is not required. Do not add Shopify, shipping, PrintNode or production database credentials to this worker.

Credentials and local state are excluded from the Docker build context, and only backend JavaScript source plus installed dependencies are copied into the runtime image.

## Enable remote builds on the existing app

After the worker passes its smoke checks, apply a normal app code deployment and set these values on the existing scan app:

```env
PREFORM_EXECUTION_MODE=remote
PREFORM_WORKER_URL=http://YOUR_WORKER_INTERNAL_HOST:10000
PREFORM_WORKER_TOKEN=THE_SAME_WORKER_SECRET
```

Use the worker's actual Render internal hostname. Do not put the token in a URL, browser code, committed `.env` file or log. The worker has its own deployment lifecycle; the main app continues using its current deployment method.

The main app saves remote request receipts beside its `SESSION_DB` database by default, in `preform-worker-requests/requests.sqlite`. This must be on the app's persistent disk. Set `PREFORM_WORKER_REQUEST_DIR` to another persistent directory if necessary. A retry after an app restart reuses the accepted worker job rather than packing it again; the receipt is acknowledged only after the app saves the project change. Local mode does not open this journal. On a worker restart, queued jobs resume and any job that was running is marked interrupted for an operator to retry; uncertain packing operations are never automatically repeated.

Once a worker job is accepted, transient status-poll failures reconnect to that same job UUID until the original job deadline. Progress reports that it is reconnecting; no replacement build is submitted. Authentication, invalid responses and terminal worker errors still stop immediately. If the worker restarted, its persisted interruption result is shown rather than a generic connection failure.

The main app monitors each remote job for up to two hours by default. Set `PREFORM_WORKER_JOB_TIMEOUT_MS` to override this monitoring budget; an explicit client `jobTimeoutMs` takes precedence. Transient status reads reconnect to the same accepted UUID within that deadline. Reaching the deadline stops the app's wait, not the worker job; retrying through the request journal reconnects to that job rather than submitting another build. The per-request and artifact-transfer timeouts remain separate.

For local development, leave `PREFORM_EXECUTION_MODE` unset or set it to `local`, and keep `PREFORM_SERVER_URL=http://127.0.0.1:3010`. Local mode does not need a worker, Docker, remote job polling, or worker credentials. To disable remote mode in production, retain the saved remote build files and configure a reachable local PreForm endpoint before expecting local build preparation to work.

## Bounded native packing candidates

Build preparation offers PreForm a bounded selection instead of importing the entire remaining queue into every scene. `backend/preformCandidatePlanner.js` starts with about twice a build's expected useful part mass. The profile starts conservatively at 1.2 kg useful mass per build; verified full-height builds calibrate this toward 30% native mass packing density. Useful mass excludes estimated cage/frame material. A separate padded-envelope budget and import-count limits protect against bulky hollow parts and very large quantities of tiny models. These are admission estimates, not placement instructions or proofs that a part cannot fit. An oversized first-priority part receives a native fit test on its own.

`backend/preformPartMetrics.js` measures one oriented copy of each distinct source with PreForm in an otherwise empty measurement scene, reading its native sintered powder mass and oriented bounds. It never uses powder millilitres as a substitute for solid-model volume. Measurements are cached by source revision, saved pose, machine/material profile and native server version; unknown measurements receive nonzero conservative budgets and bounded copy counts. Repeated mesh copies use native duplication of the imported, oriented template within a candidate, preserving the saved pose and rotation locks instead of repeatedly importing and orienting identical files. FORM sources retain their embedded pose and existing model-selection behavior. Measurement scenes never contribute geometry to saved builds.

Uploaded/custom print jobs (`sourceType: custom`) get first admission priority as urgent prototypes, oldest first. Open awaiting-parts demand comes next, ordered by the oldest waiting order, then the number of blocked orders. Only the actual requested quantity receives waiting-order priority; surplus stock copies do not keep inheriting the same demand after a build is packed. Normal catalogue work follows, then overstock. Prototype age takes precedence over the current family window. Catalogue models stored in Google Drive retain normal priority, and STEP/STP uploads remain manual-preparation jobs excluded from PreForm builds. Related adapter bodies and components receive a soft preference within consecutive windows of four builds, matching the four-printer workflow. This does not arrange models together, force four equally loaded builds, or stop after four builds. The planner continues until every requested physical copy has been accounted for exactly once. Deferred families age past the affinity preference so unrelated queued work cannot be postponed indefinitely. Admission priority is not a guarantee that native PreForm will fit urgent parts ahead of every stock part in the same candidate.

Native PreForm remains responsible for arrangement, Z rotation, caging and overflow. Caged copies count in bounded cohorts with modest frame/label reserves rather than consuming one ordinary-part budget unit each. Every result must partition the offered identities exactly once into fitted and overflow copies; only fitted copies leave the planning ledger. Qualified native results adjust subsequent mass and spatial offers, while heavy overflow reduces later offers. If every offered copy fits but the build remains underfull, preparation may try one 1.5× expanded candidate in a fresh scene. It retains that candidate only if all initially fitted parts remain and more parts fit; otherwise it keeps the first result. It never inserts cages into the previously packed scene to perform this expansion. Native errors and failed validation remain failures, with the existing review-only diagnostic behavior.

## Small-part cages

The pick list's `CAGE` column accepts Yes/No (or checkboxes). Part Explorer's CAGE toggle writes this column back to the sheet. The sheet remains authoritative; ordinary queue requests and overstock suggestions use the current flag. Explicitly repack a saved project after changing its flags. Releasing a reviewed build does not silently change its geometry.

Flagged parts still require their saved orientation; native FORM inputs use their embedded orientation as before. Import each part/purpose batch directly into the final, unpacked scene. PreForm's native `PACK_VOLUME` packing arranges its contents with a requested 1.5 mm minimum spacing, then its native cage operation encloses those parts in that same scene. The alpha.2 cage endpoint does not arrange coincident models itself: a direct native test with twenty overlapping imports retained all 190 overlapping pairs after cage creation. The desktop cage tool's combined packing controls are not exposed by this endpoint. There are no application-generated arrays or individual placement transforms. PreForm may leave wider gaps and applies the material's minimum collision spacing. Cages have 1.5 mm bars and 1.5 mm part-to-cage clearance. Each cage has a physical label identifying its SKU and quantity.

Pool copies with the same SKU, source revision, purpose and saved pose before caging. Repacking starts from source parts in a fresh scene and drops previous cage identifiers. Each cage receives one complete batch of loose models. The final build pack selects the finished cage once alongside ordinary parts. It never adds more children to a finished cage.

Earlier cages act as fixed obstacles during [PreForm's selected-model packing](https://developer.formlabs.com/api-reference/modifying-models/). Even a successful pack can scatter a batch around those obstacles. Before generating a frame, check that the selected models form one connected cluster with no more than 6 mm between neighbouring bounding boxes. Also reject an envelope bigger than three times the combined volume of the individual boxes padded for 1.5 mm spacing. These are checks for wasted space, separate from the native collision and clearance checks. Repeat the cluster check after cage creation, each scene reopening and final packing. The final check allows the envelope to change as the whole cage rotates around Z.

If a loose batch is scattered, try up to two more native layouts using the same model IDs and different seeds. If no suitable arrangement fits alongside earlier cages, remove the trial and carry the entire batch to a fresh build. Only split a rejected batch into balanced halves when it fails in an otherwise empty scene. Previously saved files keep their geometry until the operator chooses **Repack this project**.

Hole size is estimated from the oriented bounding box as 35% of its middle dimension, rounded down to 0.1 mm and capped at 3 mm. This helps retain thin shims without making nearly closed walls from their thickness alone. Check irregular or hollow shapes in PreForm. An estimated opening below 0.5 mm requires review. Batches contain at most 128 parts per cage. A singleton failure identifies the part and reports the native failure without assuming its orientation or CAGE flag is wrong.

A FORM containing one complete visible cage in a single scene counts as one queue unit per requested copy. Each copy is opened separately and transferred by its native root into the fresh scene before importing loose parts. Every member receives a unique tracking name. Check the original layout after reopening and packing, including the relative positions, scale, mesh hashes and orientation locks. Any additional loose models or scenes require a separate file. In build review, the supplied cage shows the number of parts inside. Browser previews show the contents and the downloaded FORM includes the frame. For overstock, enter the number of complete cages.

Only CAGE-flagged loose parts receive new frames. The obsolete `PREFORM_PACK_AND_CAGE` environment switch has no effect. Create the native cages first, saving and reopening the complete scene after each cage to materialize its geometry before the next native packing operation. After importing ordinary parts, refresh the complete scene again, then ask PreForm to pack ordinary parts and whole cage roots together in one pass with the usual 4 mm spacing and 5 mm wall margin. In a six-cohort test on PreFormServer 3.66 without these checkpoints, later copies remained coincident despite a successful packing result. Whole-scene FORM round trips preserve native cage frames, labels and CAD/texture data. Temporary packing files are retained until the final project has been saved and are then removed. Cages retain X/Y rotation locks while Z rotation remains free. Quantities for generated cages count the contained parts.

Completed cages are never transferred from temporary caging scenes or inserted into already packed layouts. In a reproduced PreFormServer 3.66 case, sending two of six completed cages into a scene crowded with unpacked ordinary models displaced their children and produced internal overlaps before outer packing even began. The preparation flow avoids that transfer entirely. Clear source-template references between batches so an ordinary FORM alias cannot duplicate from a source model that is now inside a cage.

Quantity-free overstock fill also creates cages and reduces batch sizes to fit the remaining space. It stops at 1,000 added parts per attempt and tells the operator if that limit is reached. Removing caged overstock removes its frame as well.

Top-ups involving any cage rebuild the complete target layout from source jobs in a fresh, unpacked scene. Native caging happens before the final mixed pack, and every saved part must still fit; candidates that displace saved work are discarded and retried with fewer additions. The operator is told to review the repacked layout before printing. Quantity-free fill also uses fresh complete candidates, with a maximum of 1,000 added copies. Ordinary top-ups with no cages continue to keep saved parts fixed. Model and group IDs change during reopening, so jobs are matched by unique saved names; fixed-position comparisons allow only serialization noise (0.0001 mm/degrees, scale 0.000001). A missing part aborts the operation without replacing the saved project.

## Review warnings and failed operations

Newly available missing models must have current orientations before regeneration or repacking. Repack includes recovered, oriented models. Files that remain unavailable can still be left out, with an incomplete-build warning.

Before saving a layout, the worker checks model counts, finite transforms, build bounds and coincident identical instances. For scenes containing cages it also uses PreForm's native full-frame bounds and interference checks: zero physical cage overlaps, 4 mm external spacing (0.001 mm numerical tolerance), and 1.5 mm between contained parts. The positive internal-spacing check excludes a cage's own frame/child pairs, while the zero-overlap check still includes them. These are native geometry checks, not bounding-box guesses; ordinary concave parts may legitimately have overlapping bounding boxes. Every retained or released scene is checked before a combined project is saved or exported. Cage checkpoints require validation version 2 and `cage-frame-clearance`; older cage files remain unverified until checked again. Older worker results cannot newly release unchecked cages or clear a known-invalid finding, and clearing that finding also requires a fresh artifact path. Review the FORM file in PreForm before approving the project. Failed operations retain the saved checkpoint and its review download. Missing, failed or unverified layouts have persistent warnings and `WARNING-REVIEW-ONLY` download filenames. Operator approval records external review and does not clear these findings or certify the stored geometry. Previously saved revisions remain immutable, including when a shared output directory is configured.

If packing validation rejects a new layout, the worker also attempts a separate, uniquely stored diagnostic FORM before cleaning up its scenes. It contains the operation's still-loaded scenes, which can include retained source scenes and partially prepared work. This never creates a saved project, releases a build, reserves queue cards or replaces the previous revision. The failed task offers an authenticated review-only download with a `WARNING-REVIEW-ONLY` filename and an explicit do-not-print warning. If diagnostic export fails, the original packing error remains the result. Existing failures that predate this capture cannot recover their deleted geometry.

Collision errors identify the first offending named pair and retain up to 12 bounded pairs, classified as cage/own-child, internal or external. Raw scene data, paths and arbitrary worker response fields are not forwarded as diagnostics. The task download endpoint looks up the artifact from the authenticated shop's stored failed task; it does not accept a file path from the browser.

Packing changes must be deployed to the worker as well as the main app. The worker's independent deployment lifecycle remains unchanged; finish active jobs before updating it.

The **SLS builds** workspace contains preparation, orientation, review, top-up, **BUILDS APPROVED** and **Return parts to queue** controls. Print Queue links to this workspace and shows read-only progress while work runs. To return a saved project, confirm that none of its parts have printed. The app marks the old build **Redundant — parts returned to queue** and returns its original cards, including tracked overstock, to Needs Printed without duplicating quantities or changing files, children or instructions. Return every project you want to combine, then use Prepare SLS Builds to pack the combined queue. Work past In Build, put-away work and cards assigned to a newer project cannot be returned through an older project. Redundant layouts remain available only as reference downloads named `REDUNDANT-DO-NOT-PRINT`, and cannot be repacked or approved. Previously returned projects receive the same redundant label automatically. This action runs entirely in the app; PreFormServer and Drive are not needed.

## Background build progress

The SLS builds workspace submits long operations with `async: true`. The app responds immediately with HTTP 202 and a durable task reference; it continues preparing and committing the project independently of the browser connection. `/api/preform-tasks/current` and `/api/preform-tasks/:id` provide authenticated, shop-scoped progress and the final result or original error details. Refreshing or opening another tab reconnects to the same task. Identical active requests share a task; conflicting build operations for that shop are refused until it finishes, including requests from older open tabs. Instant return-to-queue actions retain their normal response.

The bar shows measured counts while checking files, downloading, importing, making cages and saving. Packing has an indeterminate bar because PreForm does not provide a reliable overall completion percentage. Counts belong to the current step, not the complete preparation. Progress messages contain fixed labels and counts, without model paths or credentials. The main app stores task selections and results in its persistent session database; callbacks and credentials are not included in worker request identities.

Browser refreshes do not interrupt a task. If the main app process restarts before recording completion, the task is explicitly marked interrupted rather than silently rerunning local geometry. Check saved builds before retrying; remote retries use the existing worker request journal to reconnect where possible. Deploy the worker update for detailed remote stages. Older workers still support the background task and show generic running/packing progress.

## Verification

The process supervisor can be checked independently of Formlabs and Drive:

```sh
node --test deploy/preform-worker/supervisor.test.js
bash -n deploy/preform-worker/entrypoint.sh
```

Build the actual Linux image when Docker is running:

```sh
docker buildx build --platform linux/amd64 --load \
  --file deploy/preform-worker/Dockerfile \
  --tag scan-app-preform-worker:test .
```

For an isolated local worker trial, put worker-only secrets in a private file outside the repository, then run:

```sh
docker run --rm --platform linux/amd64 \
  --publish 127.0.0.1:10000:10000 \
  --mount type=volume,src=preform-worker-test,dst=/var/data/preform-worker \
  --env-file /ABSOLUTE/PRIVATE/PATH/preform-worker.env \
  scan-app-preform-worker:test
```

Before production cutover, check actual STL and textured FORM inputs, saved orientation requirements, overflow into multiple builds, one FORM containing every scene, partial-build reopen/top-up/repack/release, downloads, concurrent request handling, and recovery after restarting the worker. Check a representative large build for memory use and processing time. Preserve a separate copy of any existing saved build files before moving them to another filesystem or changing their paths.

Verified on 14 December 2026: the complete Linux/amd64 image built successfully under Docker Desktop on the development Mac. An isolated startup test with no Google credentials became healthy in 8.27 seconds and passed its Docker health check. A separate test then used the existing service account to read the existing `RAFFICA-M4.stl` from Drive, without changing Drive files, the app database, or the real print queue:

- Missing saved orientation correctly blocked preparation with `PRINT_ORIENTATION_REQUIRED`.
- Two copies with a test-only orientation packed in approximately 4.1 seconds and exported a 642,695-byte native FORM file. The manifest retained 4 mm part spacing, 5 mm wall spacing, free Z rotation, and no grouping.
- The same saved FORM downloaded byte-for-byte after replacing the container. After an actual container restart, the worker became healthy, reopened that FORM and repacked both models successfully. This test found and verified the stale-Xvfb-lock fix above.
- Adding a third queued copy to the saved build succeeded in approximately 2.6 seconds. The print settings were Fuse 1+ 30W / Nylon 12 / `DEFAULT_V5` at 0.11 mm. The partial build correctly failed the 90%-height / 20%-density release check.
- A second real Drive trial imported two copies of the CAD-based `t1p-handstop.form` without any saved orientation, packed them in approximately 4.6 seconds, and exported a 3,950,468-byte native FORM. The optional browser mesh preview reported `MODEL_NOT_EXPORTABLE` without blocking the saved build. The native FORM then downloaded unchanged after a worker restart and successfully reopened and repacked.
- Replaying an already completed job after restart reused its saved result and created no extra job. Unauthenticated access returned 401 and another shop could not read the test job (404).
- Memory observed after these small operations ranged from approximately 730 MiB for STL packing to 1.11 GiB for the CAD-based FORM trial. This is not a peak-memory measurement or a representative production packing benchmark.

The final image contained neither the local database directory, local `.env`, nor local uploads. Temporary test containers and credential files were removed.

The private Render worker also passed a cloud trial on 14 December 2026. Forty-eight STL instances packed into two scenes in 32.3 seconds, with both scenes exported in one FORM file; reopening and repacking took 31.2 seconds. Each scene held 24 instances at 95.8% build height and 23.6% mass packing density. A separate trial verified saved-build top-up and native CAD-based FORM input without a saved orientation. All trial builds used a separate test tenant and left the production queue database untouched.

The bounded planner passed a separate local native alpha.2 trial with 303 representative instances: 240 adapter bodies, 61 caged shims and two CAD-based FORM parts. With measured-file caches warm, it completed in 18.3 seconds, offering 132, 195 and 87 instances and retaining exactly 108, 108 and 87. The first two scenes reached 97.6% height and 39.8% mass density; the partial final scene remained held. The three requested awaiting-order copies landed in the first scene. The caged scene passed native bounds and interference checks at 0 mm physical overlap, 3.999 mm exterior and 1.499 mm internal clearance. One combined FORM retained all 303 parts. Native mesh duplication reduced orientation calls to four across these attempts. This is a three-source sample on a local server, not a production-wide timing guarantee.

During the 48-instance trial, the largest available 30-second samples were 1.07 GiB memory and 1.59 CPU cores on the 8 GiB / 4 CPU worker. These are sampled observations, not instantaneous peaks or a guarantee for every model mixture. Check resource use with larger production batches, and review texture appearance in PreForm when needed.

Sources: [Formlabs Docker guide](https://developer.formlabs.com/guides/preform-server-docker/), [PreForm CLI options](https://developer.formlabs.com/resources/preform-server-cli/), [Render Docker support](https://render.com/docs/docker), [Render persistent disks](https://render.com/docs/disks), [Render private networking](https://render.com/docs/private-network), [Render Blueprint reference](https://render.com/docs/blueprint-spec).

### Project approval and queue stages

Download the combined FORM, review or edit it in desktop PreForm, then use **BUILDS APPROVED**. Approval moves fully packed SLS cards, including custom jobs and tracked overstock, from **Needs Printed** to **In Build** in the same database transaction. The app checks all required copies and selected components across the saved builds. Missing, skipped or partially packed work stays in **Needs Printed**. The app also checks existing approved reservations at startup. Later production stages are preserved.

Approval uses the saved layout and requires no printer connection. Local edits in desktop PreForm do not update the saved project. Fullness remains guidance and all file and packing warnings remain visible. The Fuse sync moves matched work to **Printing** and fully printed jobs to **Pre Dye**.

Approved cards retain their build allocation so another preparation cannot pack the same Needs Printed work again. Operators can drag approved cards through stages themselves. Returning a progressed card explicitly to Needs Printed releases only that card's old allocation for redo. Historical project saves and repeated approvals cannot reclaim work assigned to a newer project. Repacking or topping up invalidates project approval for the new layout while preserving manual control of previously approved cards. Quantity and deletion guards still protect allocated work.
