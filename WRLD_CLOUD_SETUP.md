# WRLD Cloud — private shared library
The private R2 bucket `wrld-music` is served through
`https://wrld-cloud.zaavangonzaless.workers.dev`. Your computer can be off.
Keep the bucket private and retain the Worker bindings `MUSIC_BUCKET` (R2),
`SYNC_DB` (D1), and secret `WRLD_ACCESS_TOKEN`. Never place the owner secret
in the APK, GitHub, or an invitation.

## Android v2.0.22
- Existing owner and guest credentials stay encrypted on the device. A fresh owner device can use advanced owner setup if necessary.
- A new guest taps **Connect to WRLD Cloud**. Android generates an encrypted random credential; no token or link is entered.
- The owner opens Settings → Connection requests, verifies the requesting device/model and matching device code, then taps Approve. The guest automatically checks status while the cloud source is open; no separate step is required.
- Requests expire after 48 hours. Pending and declined devices cannot authenticate to the library. Guest profiles have separate likes, playlists, history, and listening time. The owner can revoke any guest without changing the owner key.
- Existing invited guests remain supported, while v2.0.22 no longer creates or opens invitation links.
- Local playback remains offline, and catalog durations are indexed by the cloud.

## Deploy the Worker
In Cloudflare, open the existing `wrld-cloud` Worker, replace its source with
`cloud/worker.js`, retain the existing R2, D1, and secret bindings, and deploy.
The Worker creates supplemental tables automatically when first used; it does
not replace or delete the existing owner `sync_state` table. Verify an
unauthenticated request to `/api/tracks` still returns 401. An authenticated
owner catalog should report `durationStore: true` and `connectionRequests: true`.
Run `node cloud/test-worker.mjs` with Node 24+ to exercise the API locally.

The initial shared metadata index needs to populate before every duration is
available on a fresh installation. Only authorized library files are used.
Windows continues to use its owner connection; the catalog also exposes
durations in milliseconds when available.

## Automatic backend metadata (v2.0.21)
Upload the audio object normally to the private R2 bucket; there is no second upload, metadata form, or phone indexing. On Workers Paid, optional Cloudflare R2 object-created notifications can feed the `wrld-media-index` Queue with `wrld-cloud` as its consumer (batch size 1). A one-minute Cron Trigger (`* * * * *`) also backfills older objects and resumes bounded frame counting. The backend retains valid shared lengths and processes new or replaced versions. The Android app reads the catalog and silently refreshes metadata while visible; it never probes cloud audio for metadata or uploads a second duration record. Unrecognized or damaged files remain unknown rather than displaying a guessed length. Existing owner and guest profile tables are unaffected.
