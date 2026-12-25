# WRLD Cloud — private shared library
The private R2 bucket `wrld-music` is served through
`https://wrld-cloud.zaavangonzaless.workers.dev`. Your computer can be off.
Keep the bucket private and retain the Worker bindings `MUSIC_BUCKET` (R2),
`SYNC_DB` (D1), and secret `WRLD_ACCESS_TOKEN`. Never place the owner secret
in the APK, GitHub, or an invitation.

## Android v2.0.24 — Google account profiles (requires OAuth setup)
- New users tap **Connect to WRLD Cloud** and choose a Google account. No invitations, manual device approvals, or typed owner keys are required.
- Each Google account gets a separate cloud profile with its own likes, playlists and history. Logging in on a second Android device restores that profile.
- On a device with a previously authorized WRLD connection, use **Settings → Profile → Link Google account** before signing out. The account is linked to the exact existing profile; the database rejects attempts to link conflicting profiles. The owner's current Windows and Android legacy connections continue working.
- Sign out clears the phone's encrypted Google session and takes the app back to its offline device library; it does not delete cloud collections.
- The new API is disabled until both Google client IDs are configured, and no legacy credentials are changed by rollout. Google access is open to any verified Google account by the library owner's choice; do not distribute the APK or library access beyond authorized listeners.
- Local playback stays offline. Google authentication requires Internet and a compatible Google credential provider.

### One-time Google OAuth configuration
1. Open [Google Auth Platform](https://console.cloud.google.com/auth/overview), create or select the WRLD project, and configure external audience, branding and support email. Publish the consent configuration to production so users need not be added as test users individually. Only identity scopes are needed; no Gmail or other Google account data.
2. Under **Clients**, create a Web application OAuth client and an Android OAuth client in the same Google project. For the Android client use package name `com.wrld.player` and the SHA-1 of WRLD's permanent release signing certificate (shown as `WRLD public OAuth signing SHA-1` in the verified APK CI step). Debug or temporary-key APKs require their own Android OAuth client and cannot validate the release configuration.
3. Add the two **public** client IDs to the existing Cloudflare Worker variables `GOOGLE_WEB_CLIENT_ID` and `GOOGLE_ANDROID_CLIENT_ID`. No Google client secret is needed in the Worker or APK.
4. Deploy the new Worker with existing bindings intact. Test connection on a permanently signed APK, including owner linking, fresh accounts, sign-out, two-device persistence and offline local playback, before publishing an update.

## Deploy the Worker
In Cloudflare, open the existing `wrld-cloud` Worker, replace its source with
`cloud/worker.js`, retain the existing R2, D1, and secret bindings, and deploy.
The Worker creates supplemental tables automatically when first used; it does
not replace or delete the existing owner `sync_state` table. Verify an
unauthenticated request to `/api/tracks` still returns 401. An authenticated
owner catalog should report `durationStore: true` and `connectionRequests: true`.
Run `node cloud/test-worker.mjs` with Node 24+ to exercise the API locally, including Google signature and profile-isolation tests with synthetic identities.

The initial shared metadata index needs to populate before every duration is
available on a fresh installation. Only authorized library files are used.
Windows continues to use its owner connection; the catalog also exposes
durations in milliseconds when available.

## Automatic backend metadata (v2.0.21)
Upload the audio object normally to the private R2 bucket; there is no second upload, metadata form, or phone indexing. On Workers Paid, optional Cloudflare R2 object-created notifications can feed the `wrld-media-index` Queue with `wrld-cloud` as its consumer (batch size 1). A one-minute Cron Trigger (`* * * * *`) also backfills older objects and resumes bounded frame counting. The backend retains valid shared lengths and processes new or replaced versions. The Android app reads the catalog and silently refreshes metadata while visible; it never probes cloud audio for metadata or uploads a second duration record. Unrecognized or damaged files remain unknown rather than displaying a guessed length. Existing owner and guest profile tables are unaffected.

## Windows Google sign-in and monitor-relative layout
The Windows build uses the same Google identity challenge and profile APIs as Android.
In the existing **Web application** OAuth client, add **Authorized JavaScript origins**
`http://localhost` and `http://localhost:18766`. The native app starts a temporary
loopback-only sign-in receiver on port 18766 and opens the user's normal browser.
No Google client secret, owner key entry, device approval, or invitation is needed.
The user chooses a Google account in the browser; the existing Worker verifies the
signed ID token and one-time nonce. WRLD saves the returned session with Windows
DPAPI. The receiver closes after the attempt. Sign-in can be cancelled in the app or browser, and failures stay visible for retry. If Google reports an origin mismatch, verify both exact Authorized JavaScript origins above on the existing Web client (not Android client), save, and try again after the settings propagate. Cloud music and collections are
available only after authorization. Link an existing legacy profile explicitly
before switching accounts if you need to preserve that profile relationship.

New installations require Google sign-in and then choose whether to enable the local
player. Existing installations retain their local collections and source preference.
The cloud catalog supplies shared metadata; Windows never scans cloud audio for
durations. Cloud playback uses a bounded 500 MiB private range-block cache keyed by
session and object revision. Local playback and local collections do not use WRLD Cloud.

Desktop widths are calculated from the current monitor's work area and DPI; the
collapsed width is approximately 400/1080 of the available height, with a usable
minimum and a fit limit, and expanded mode doubles it. Settings offers an 80–125%
window scale. The taskbar is respected and native topmost/minimize behavior is retained.
The desktop opens directly to setup or the library. No launch animation or preview is included.


## Google-only cross-device playback sync (Android and Windows)
Deploy the updated `cloud/worker.js` before distributing clients that use
`/api/playback-sync`. The existing Google OAuth configuration and D1 binding
are sufficient; three supplemental tables are created automatically. The API
requires an authenticated Google account session and scopes all state to the
server-verified Google profile. Legacy owner keys and guest credentials cannot
read or write these checkpoints.

Cloud mode synchronizes the current track and position, queue and rolling
shuffle pool, repeat mode, luck preference, and cumulative listening statistics.
The receiving player restores paused rather than starting playback remotely.
A newer explicit playback action claims the session, and passive updates from
an older device cannot overwrite it. Listening counters are merged per
installation to make repeated uploads idempotent. Local-only listening data,
local track IDs, audio and file paths are never sent to this endpoint. Previous
Windows mixed-source listening totals are not retroactively uploaded. Existing
likes, playlists and history continue to use the established profile sync.

Run `node cloud/test-worker.mjs`, `node android/scripts/test-cloud-playback-sync.js`,
`node tests/test_windows_playback_sync.cjs` and the Python test suite before
release. Verify with two signed-in devices and an unrelated Google account;
verify that local mode and legacy keys cannot use the new endpoint. An older
Worker or unavailable network leaves playback usable with device-local state.

Playback continuity uses a five-second active heartbeat and a short,
server-stamped playing lease. A newly opened source checks once; a visible
paused follower polls only while a fresh remote checkpoint reports active
playback. A paused or disconnected source expires that lease, so idle apps
do not repeatedly contact the server. If playback begins after both devices
are already idle, returning to WRLD performs the initial check. Pausing
writes a final checkpoint, and a failed explicit session claim is retried
rather than silently discarded.
