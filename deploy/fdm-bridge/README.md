# Local FDM printing bridge

The iPad uses the app's **FDM printers** page. This Mac maintains an outbound HTTPS connection to the app and a local MQTT/FTPS connection to each Bambu printer. The printers need no public ports and their LAN access codes stay on the Mac.

```mermaid
flowchart LR
  iPad["iPad · PRINT NEXT / CLEAR & PRINT NEXT"] --> App["Render · durable FDM queue"]
  App --- DB[("SQLite · quantities, bed cycles, commands")]
  Drive["Google Drive · prepared 3MF / sliced plates"] --> App
  Mac["Workshop Mac · local bridge + offline slicer"] -->|"HTTPS · scoped bridge token"| App
  Mac -->|"MQTT TLS · status + one explicit start"| Printers["H2S · H2D · X1C"]
  Mac -->|"FTPS · prepared plate"| Printers
  Operator["Operator · clear bed + resolve ambiguous filament choices"] --> iPad
```

## Setup

1. Open `/fdm_printers.html` in the app. Create a local bridge and save its one-time token privately. Register each printer's public ID, model, bridge ID, nozzle size and material. Use 0.4 mm and PLA Basic for the workshop defaults. The cloud never needs a printer IP, serial or LAN access code.
2. On one **idle** printer, enable **LAN Only → Developer Mode** on its touchscreen. USB printing remains available. LAN-only mode disables Bambu Handy/cloud access. Do not change mode during a print.
   This controller uses direct MQTT/FTPS rather than Bambu Connect. On firmware with authorization controls, standard LAN mode does not provide the direct command access required to start prints; use LAN Only with Developer Mode. Receiving status alone does not establish print-control access. See [Bambu's integration guidance](https://blog.bambulab.com/updates-and-third-party-integration-with-bambu-connect/).
3. Install Node 20.18 or later and Python 3 on the Mac. Run `npm ci --ignore-scripts` in this directory.
4. Run `node setup.js --config /absolute/private/path/config.json`. The wizard checks the app bridge, discovers or accepts a printer address, verifies its certificate identity, and asks you to trust its fingerprint. It can use Bambu Studio's saved access code for that exact serial. Credentials are never printed or uploaded.
5. Configure the fitted nozzle and saved printer profiles. Load and identify the actual filament on the printer. The app uses fresh reported spool information; H2D recipes retain explicit physical extruder assignments.
   Printer cards normally show the job, progress/time, operator actions and any blocking reason. **Debug mode** reveals LAN connectivity, Developer Mode confirmation, control ownership, raw job/file details and printer settings links; the browser remembers this display preference. Developer confirmation comes from the private workshop configuration; it is not inferred from a printer being idle. Stale or missing evidence stays unconfirmed. A printer can report its current job while remaining unavailable for remote printing.
6. Start with `node bridge.js /absolute/private/path/config.json`. Setup defaults to status-only operation (`printingEnabled: false`, `uploadEnabled: false`). Confirm live statuses, then enable `printingEnabled` and restart the bridge when ready for operator-requested prints. There is no automatic queue start just from enabling the bridge.
7. Open recipe setup from a catalogue SKU or uploaded prototype job; its identity is locked. Select one printer model, paste the Drive file link, and choose the prepared plate and **finished units per plate**. The filename is read from Drive automatically and checked again when saving; inaccessible files show an access error. Printer and bridge configuration lives on the separate **Printer setup** page. Assemblies may have several mesh objects per finished unit; this count is deliberate operator configuration. A file containing several different SKUs needs separate reviewed recipes/plates.
8. The dashboard shows the next request and selects a compatible fitting recipe automatically. Existing sliced recipes take priority, with the largest fitting plate in that group preferred; tied choices remain selectable. Smaller plates can fulfil a larger request through repeated operator **Clear & Next** actions. The displayed plate plan uses the selected variant's remaining quantity; a remainder below the plate size stays queued for a smaller recipe, without silently printing surplus. Without a fitting recipe, the primary action opens **Set up [printer model] recipe** for that selected part, with the printer type preselected. Disabled print actions are grey and show their blocking reason. A single used file filament with one matching reported PLA feed can use that slot directly, including a black X1C plate whose file has other unused filament IDs. If recipes, ordered variants or usable slots are ambiguous, choose the relevant option. Multiple used filaments retain their separate file assignments and require their mappings to be resolved. No material/bed/filament confirmation checklist is shown.
9. Clear the physical bed and press **Print next**, or **Clear & Print next** after a finished plate. A failed plate still requires its recovered-good quantity, including zero. That action reserves one recipe plate, prepares and uploads it, then starts that exact job once.
   A rejected request remains visible on its printer card and in the status message across automatic refreshes, including temporary review-loading failures. Reload that request explicitly after correcting the cause, or select a changed request; refreshing never retries a rejected print automatically.
   If a claimed request definitively failed before starting while the printer still shows its already-cleared previous job, the card says **Print did not start**. **Clear & retry this job** repeats the original recipe and filament choices; **Return to queue** releases its remaining units without starting anything. Both record zero output for that unstarted request. Started, uncertain or unrelated physical jobs retain the normal reconciliation checks.
10. The progress panel tracks preparation and sending. The bridge rechecks fresh printer state, fitted nozzle and every selected feed before the start. After its single Start attempt, it waits up to **three minutes** for matching job telemetry, polling fresh status every two seconds. Early idle/preparing updates and temporary reconnects keep the app waiting for confirmation. An expired window remains uncertain and cannot trigger another start. The confirmation deadline survives app refreshes and bridge restarts. The optional private configuration value `startConfirmationTimeoutMs` accepts an integer from 10,000 to 600,000 milliseconds; the default is 180,000. Only matching job telemetry establishes printing.
11. Existing **File uploaded** jobs can use **Start uploaded file**. This keeps the same run, reservation and filename: the bridge verifies its original source, immutable prepared copy and exact remote bytes before starting it once. It does not download the source again or upload another copy.
12. Upload-only `printer_screen` jobs remain supported for existing integrations. They wait for a manual touchscreen start; on the X1C, open the folder icon → **SD card** and select the displayed filename. Uploading alone never counts printed parts. Finished cards use the existing Complete / Put Away flow.

Keep the Mac awake and the bridge running while the queue is used. A disconnected bridge cannot start a job. A cloud or Mac restart never repeats a print-start attempt. An old uploaded file needs a fresh explicit Start uploaded file action before it can run.

## Production and local testing on the same printers

Use one Mac controller for both apps. Production and development keep separate print queues, bridge tokens and command journals; the controller shares one local connection to each physical printer and reserves it while either app has a pending file or active print. Use the same public printer ID and model in both apps. Keep LAN credentials, filament routing and the physical `printers` list in the one private Mac configuration.

The existing top-level `appUrl`, `token`, `bridgeId` and `stateDir` remain the **Production** connection. Its journal stays at the current location. To connect a separately running local development app, create a bridge token in that app, register the same printers there, then add this optional `connections` array to the private configuration:

```json
"connections": [
  {
    "id": "development",
    "name": "Development",
    "appUrl": "http://127.0.0.1:3000",
    "bridgeId": "workshop-mac",
    "token": "SEPARATE_ONE_TIME_SCOPED_TOKEN_FROM_THE_DEVELOPMENT_APP"
  }
]
```

The controller can use the stable loopback URL while a browser or Shopify reaches the local app through ngrok. Each connection requires its own token; never copy the production token into development. HTTPS is required for other hosts. Connection IDs, app origins and journal directories must be distinct. Per-app printer, state-path and printing-setting overrides are rejected.

The development journal is stored under `<stateDir>/apps/development`; production retains `<stateDir>/journal.json`. Keep these files when either app is temporarily unavailable. One unavailable endpoint does not stop the other connection. Run only this shared controller, with its existing process lock, rather than a second bridge process for development. Start with global `printingEnabled: false` and `uploadEnabled: false`, then verify both apps' status displays before enabling transfers.

## Start automatically on this Mac

With the private configuration set to `printingEnabled: false` and `uploadEnabled: false`, preview the per-user LaunchAgent without changing anything:

```sh
node install-service.js --config /absolute/private/path/config.json --printplist
```

When ready, install and start status checks with the explicit `--install` option instead of `--printplist`. The helper writes `~/Library/LaunchAgents/me.airtac.fdm-bridge.plist` using this checkout and Node executable. The configuration must be mode 0600 in a mode 0700 directory; `stateDir` must be inside that directory. Private logs go in its `logs` subdirectory. Stop any manually running bridge first; the helper never removes its journal or lock.

The agent restarts the bridge after login or process exit. Installation refuses enabled printing or transfers, so first confirm status-only telemetry in the app. Enable transfers afterwards and restart the existing service. It does not keep the Mac awake; sleep or logout interrupts queue connectivity.

## File preparation and workshop defaults

- Prepared oriented `.3mf` files use trusted local Bambu machine, process and filament profiles. `@workshop-default` resolves to the printer's 0.4 mm machine profile, 0.20 mm Standard process and Bambu PLA Basic filament profile.
- Overrides apply 0.2 mm layers, four walls, build-plate-only supports, critical regions only and a 45 degree support threshold. Touchscreen-start preparation preserves the file's individual filament colours and assignments. H2S uses strong part/overhang cooling while retaining the profile's first-layer fan policy.
- **Saved plate** preserves the source's existing layout and reviewed finished-unit count. The Mac's normal arrangement distance was 1 mm, so the default minimum is **1.25 mm**, configurable as `normalPartSpacingMm * partSpacingMultiplier`. Tight layouts must be adjusted in Bambu Studio. Saved orientations, positions and counts are checked after slicing.
- **Arrange copies of this oriented file** (`layoutMode: repeat_oriented`) uses one finished unit on plate 1 of an unsliced, single-filament Bambu 3MF. The unit can contain a compound assembly. The app lays out exactly the recipe's units per plate in an XY grid, preserves all orientation, scale, painting and Z coordinates, reserves bed edges/exclusions and fails if the requested count cannot fit. Bambu's CLI then slices with orientation and arrangement disabled; the resulting geometry and exact instance count are checked again. Multicolour layouts with purge towers use a saved plate. The native CLI's best-effort repetition option is deliberately unused because it can reduce quantities and does not expose the required spacing.
- Already sliced `.gcode.3mf` files are validated against printer/model/nozzle/material/plate metadata and copied without running a slicer. Their existing process settings remain those saved by the operator; the adapter does not silently reslice them.
- Before approving an oriented SKU recipe, the app searches accessible Google Drive files for an existing sliced plate with the same part and finished-unit quantity, such as `SIDEWINDER-GLKx1.gcode.3mf` or `SIDEWINDER-GLK-X1Cx1.gcode.3mf`. Printer, nozzle, material and selected-plate G-code are verified from the archive. The chosen file and its hash appear in the inspection and are fixed for that run. An explicitly selected sliced file takes priority; ambiguous or incomplete searches require attention rather than silently slicing. With no suitable file, the oriented source is used and a verified matching cached slice is reused before native slicing. Uploaded prototypes without a catalogue SKU use their explicitly selected source.
- Filament setup is reported by the printer. The app defaults to a sole matching fresh feed and asks for a mapping only when the choice is ambiguous. Automatic single-feed selection requires exactly one proven used file filament; unknown or genuinely multiple filament usage cannot be silently flattened. Existing sliced bytes and native saved palettes/painted assignments are preserved while physical feed routing is recorded separately.
- Prepared files are bound to an inspected SHA-256 digest and filament definitions. Changing the file in Drive invalidates its previous inspection. Native slicing also checks that saved positions, orientations and painted filament assignments remain intact. The app server needs Python 3 for bounded archive inspection.
- Raw STL recipes must first be saved as a reviewed oriented 3MF. STEP/STP files remain manual-preparation downloads.

**Setup leaves native slicing disabled by default** (`slicer.nativeSlicingEnabled: false`). The installed Bambu Studio 02.04.00.70 has the upstream command-line null-plater crash fixed by [#9941](https://github.com/bambulab/BambuStudio/pull/9941). A separate official, checksum/signature-verified **02.09.02.65** copy successfully sliced/exported a real three-part X1C project with the workshop process defaults and preserved geometry. All three models' trusted profiles resolve, but physical printing and H2D routing still need device-specific verification. This Mac's desktop app was not replaced.

Enable native slicing only with that verified isolated executable, matching trusted resources and `cliSupportsDataDir: true`. Every invocation gets its own `--datadir`, preventing changes to the desktop application's settings. Already sliced files need no native slicer. Prepared outputs are cached by source/recipe/printer and verified tool/profile fingerprints; each run gets its own immutable checked copy. Native preparation is serialized on this Mac while other printers continue reporting and accepting their explicit requests.

## Dispatch behaviour

The app checks open orders tagged `new_order` roughly every two minutes, and **Refresh lookahead** requests an immediate scan from the FDM print queue. Lookahead runs in the background independently of the operator printer dashboard, which omits these management controls. It excludes cancelled, refunded, fulfilled, held and locally progressed orders, expands FDM parts using the pick-list BOM and row-specific notes, and counts remaining ordered units rather than RSQ batches. Known Awaiting Parts requirements remain linked when an order leaves the new-order flow. The queue's lookahead status bar shows the last completed scan and whether Shopify grants access to all order history or only the last 60 days.

Set **SKIP FDM LOOKAHEAD** to **Yes** in the pick-list sheet for parts printed in bulk. Automatic lookahead skips that part whether ordered directly or required as a sub-SKU; unflagged parents, children and siblings remain eligible. Blank/No retains normal lookahead. Explicit operator **Awaiting Parts** requests still add the flagged part at the requested quantity. On the next successful scan, untouched automatic requests for newly skipped parts retire; printer history and already committed work remain recorded.

FDM is made fresh for each order. Each order/SKU has its own flat queue card and durable request links, showing its order number, quantity and whether it came from unpicked-order lookahead or Awaiting Parts. Awaiting Parts updates the same order's request immediately, including quantity changes, rather than creating a second job. Those links survive completion, put-away and restarts. Other orders, unrelated catalogue batches and old printed output do not supply a new order. Existing tracked links remain intact; untouched legacy cards shared by several orders are safely split on the next successful scan. An incomplete Shopify/Sheet read leaves the previous successful queue coverage unchanged.

Ordered variants have separate queue cards, so colour batches keep their own quantities and history. Untouched mixed cards are split on refresh; cards with physical or manual history remain intact. A partial SKU-only Awaiting Parts request that does not identify the missing variant is marked for variant review rather than assigning a colour arbitrarily. Printed and reserved variant quantities are checked across all cards for that order and SKU.

Order variants appear under each linked FDM request, including separate quantities for variants sharing a SKU. Components identify their ordered parent when its variant provides the context. These are labelled **Order variants**: a partial print request may be for fewer units, and its missing-quantity selection does not identify which variant is missing. Known details survive Awaiting Parts and restarts; empty/default variants stay hidden.

Only untouched lookahead cards grow, shrink or retire automatically when demand changes. Printer allocations and printed history remain intact; cancelled demand is checked again against the latest scan before a start command is sent. A partly printed card can offer **Close unused remainder**, which records the actual output and allows normal putting-away. Unallocated lookahead cards can still be moved manually to Printing/Complete for USB/manual production. A manual move to Printing claims the card so the automatic bridge cannot print it too.

Use **× → Delete** to remove an unassigned, unprinted FDM request when stock is available, the order is cancelled or the part is no longer needed. The app remembers the removed quantity for that order, SKU and variant, so refreshing lookahead or repeating the same Awaiting Parts request does not recreate it. New orders, other variants and extra ordered units still queue normally. Deletion does not change the order or count anything as printed. Assigned or printed work must be finished or reconciled first.

Prototype uploads take priority, then requests already awaited by their orders, then unpicked-order requests, then independent catalogue work. Priority follows the actual request card rather than promoting unrelated work for the same SKU. It drops once that request's units are printed or reserved; output consumed by an older order cannot mask a newer order's demand. Printer compatibility and recipe batch size still apply. One SKU can have different recipes for different printers. A full-plate recipe only runs when enough demand exists, unless catalogue overstock has explicitly been allowed. Good surplus units get a completed FDM queue card, so normal putting-away/overstock messaging remains available. Prototype recipes cannot silently create surplus.

Queue quantities are reserved across printers. Root parts and sub-SKUs have separate required/printed/reserved counts. A card becomes complete only once every required component is credited. Current sheet `REWORK` flags exclude parts from automatic dispatch, including a final check immediately before starting. Manually managed, unallocated FDM cards retain normal drag controls.

Each operator action has a durable printer cycle and idempotency key. Commands are claimed once by a stable journaled worker identity. The bridge checks fresh idle state, the configured nozzle, selected PLA feeds and file compatibility, then validates that the queued request remains active. It fsyncs its start intention before one non-retained MQTT QoS-0 start message, with offline queuing disabled. Matching job telemetry establishes printing; an uncertain start is never repeated. An existing upload-only file holds the printer's shared ownership and can be promoted to a start only by its own explicit request, after local and remote hash verification.

The bridge stores a private journal and lock under `stateDir`. Never delete the journal to fix a connection problem. A stale lock may be removed only after verifying that its recorded process has stopped. A command in the journal is never resent. Missing/changed certificates, stale status, an unrelated print or changed nozzle prevent transfers. Manual/USB prints are observed but never credited to a queued run merely because the printer finishes.

When **Clear & Next** hands one printer to another job in the same queue, the bridge checks its previous ownership again immediately before acquiring the new request. It releases the old ownership only after the exact previous run is confirmed cleared and fresh printer telemetry is stopped. Another queue's ownership and uncertain starts remain protected.

## Example private configuration

Use the wizard to populate actual credentials, identity and routing. Store the file with mode 0600, its parent and `stateDir` with mode 0700, outside version control.

```json
{
  "appUrl": "https://shopify-scan-app.onrender.com/",
  "bridgeId": "workshop-mac",
  "token": "ONE_TIME_SCOPED_TOKEN_FROM_THE_APP",
  "stateDir": "/absolute/private/path/state",
  "printingEnabled": false,
  "uploadEnabled": false,
  "slicer": {
    "nativeSlicingEnabled": false,
    "executable": "/path/to/verified/offline/BambuStudio",
    "profileRoot": "/path/to/trusted/profiles/BBL",
    "cliVersion": "VERIFIED_VERSION",
    "cliSupportsDataDir": true,
    "normalPartSpacingMm": 1,
    "partSpacingMultiplier": 1.25
  },
  "printers": []
}
```

## Verification

Run `npm test` in this directory and `node --test test/fdm-*.test.js` from `backend`. These use fake transports and bounded synthetic archives; they do not heat, move or print on a real printer. Real-device validation must separately cover read-only telemetry, a unique file upload, correct feed/extruder mapping and one operator-confirmed physical print for each model/firmware in service.

Protocol references: [Bambu's LAN Developer Mode announcement](https://blog.bambulab.com/updates-and-third-party-integration-with-bambu-connect/), [Bambu Studio CLI](https://github.com/bambulab/BambuStudio/wiki/Command-Line-Usage), [H2D manual](https://csm.bblcdn.com/hub/4668d0ca43994ff3bff4b37f1a65c2e7.pdf), [network command observations](https://github.com/scarlton/open-bambu-networking/blob/master/NETWORK_PLUGIN.md). Direct LAN APIs are not an officially supported Bambu integration contract; keep model/firmware validation separate from queue tests.
