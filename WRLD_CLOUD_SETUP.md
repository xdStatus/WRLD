# WRLD Cloud — private shared library
The private R2 bucket `wrld-music` is served through
`https://wrld-cloud.zaavangonzaless.workers.dev`. Your computer can be off.
Keep the bucket private and retain the Worker bindings `MUSIC_BUCKET` (R2),
`SYNC_DB` (D1), and secret `WRLD_ACCESS_TOKEN`. Never place the owner secret
in the APK, GitHub, or an invitation.

## Android v2.0.20
- Existing owner connection stays encrypted on the device. A new owner device
  can still use the optional private owner setup in Settings.
- After the updated Worker is deployed, the owner can create a one-time
  invitation in Settings and send it to a person authorized to access the library.
  Install WRLD first, then tap the invitation link. No token entry is required.
- Invitations expire after 48 hours and can be redeemed only by one device.
  Each invited profile has its own likes, playlists, listening time and history.
  The owner can revoke a guest in Settings without changing the owner key.
- Known lengths are cached in D1 once per R2 object version. Existing local
  metadata and cached lengths fill missing cloud entries; remaining durations
  are resolved with bounded indexing. Newly connected devices receive shared
  lengths on catalog load. Replacing an audio object invalidates its old length.
- Local music remains local and available offline. The library is discovered
  automatically; the manual rescan button is no longer shown.

## Deploy the Worker
In Cloudflare, open the existing `wrld-cloud` Worker, replace its source with
`cloud/worker.js`, retain the existing R2, D1, and secret bindings, and deploy.
The Worker creates supplemental tables automatically when first used; it does
not replace or delete the existing owner `sync_state` table. Verify an
unauthenticated request to `/api/tracks` still returns 401. An authenticated
owner catalog should report `durationStore: true` and `inviteSupport: true`.
Run `node cloud/test-worker.mjs` with Node 24+ to exercise the API locally.

The initial shared metadata index needs to populate before every duration is
available on a fresh installation. Only authorized library files are used.
Windows continues to use its owner connection; the catalog also exposes
durations in milliseconds when available.

## Automatic backend metadata (v2.0.21)
Upload the audio object normally to the private R2 bucket; there is no second upload, metadata form, or phone indexing. Cloudflare R2 object-created notifications can feed the `wrld-media-index` Queue with `wrld-cloud` as its consumer (batch size 1). A one-minute Cron Trigger (`* * * * *`) also backfills older objects and resumes bounded frame counting. The backend retains valid shared lengths and processes new or replaced versions. The Android app reads the catalog and silently refreshes metadata while visible; it never probes cloud audio for metadata or uploads a second duration record. Unrecognized or damaged files remain unknown rather than displaying a guessed length. Existing owner and guest profile tables are unaffected.
