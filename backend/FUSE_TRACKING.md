# Fuse tracking

The web backend reads printer status and print history from the [Formlabs Web API](https://formlabs-dashboard-api-resources.s3.amazonaws.com/formlabs-web-api-latest.html). It never sends files, starts prints or controls the printers. Local PreForm Server continues to prepare FORM files.

## Setup

1. Use the [Dashboard Developer tab](https://dashboard.formlabs.com/#developer) for the account that can see the workshop printers. Store the client ID and one-time secret as `FORMLABS_CLIENT_ID` and `FORMLABS_CLIENT_SECRET` in the web service's environment. Keep the values out of Git, logs and the PreForm worker.
2. The app discovers up to four physical Fuse printers. To select particular machines, set `FORMLABS_FUSE_SERIALS` to their comma-separated serials. Set `FORMLABS_SHOP` to the connected Shopify domain when several shops share the database.
3. After deployment, check **Print Queue → Fuse printers** for the expected devices and last sync. The backend polls once a minute, reads the current run and up to five recent prints per machine, and retries failed syncs. The queue refreshes every 30 seconds. SQLite retains the last fleet snapshot and matched run totals. Cached data is marked when out of date.

## Workshop use

- Prepare and review each saved build. Use **Copy selected build name** and paste it into PreForm for that scene before uploading. Keep the model instance names intact, especially on split custom orders. Approve the reviewed project to allow automatic stage changes.
- An online, matched run in progress moves eligible cards into **Printing** once. The count on a custom card shows how many copies are in actively printing builds. Paused and finished runs do not add to that count.
- The queue moves an approved job to **Pre Dye** when Formlabs confirms that all its required copies and components finished across all builds. The same check applies when the first sync sees an already finished job. Each set of runs is processed once per card so manual corrections persist. Unmatched, incomplete or failed prints need review. Inspect parts before dyeing. Post Dye and Complete remain manual.
- Uploaded SLS prototypes leave the queue after 48 continuous hours in **Pre Dye**. Both manual moves and confirmed prints start the timer. Moving the card out of Pre Dye cancels it. The server checks on startup and every minute, even when Formlabs is offline. Uploaded files and build history stay available.
- Each custom queue card shows the part title, requested quantity and build allocations. For STL uploads, use Preview to see the original filename. Follow a build number to open the selected scene. Simultaneous attempts for the same scene remain unconfirmed. A later reprint replaces earlier progress for that scene.
- A copy is estimated through its last layer only once the printer passes that layer or a corresponding finished build supports it. A pause or abort can leave a mix of complete layers, partial copies and untouched copies. Missing or conflicting evidence is marked unknown. Reaching a model’s last layer alone cannot move a job to Pre Dye.
