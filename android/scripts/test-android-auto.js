"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const read = p => fs.readFileSync(path.resolve(__dirname, "../app/src/main", p), "utf8");
const manifest = read("AndroidManifest.xml");
const service = read("java/com/wrld/player/PlaybackService.kt");
const browser = read("java/com/wrld/player/AutoMediaLibrary.kt");
assert.match(manifest, /com\.google\.android\.gms\.car\.application/);
assert.match(manifest, /android\.media\.browse\.MediaBrowserService/);
assert.match(manifest, /androidx\.media3\.session\.MediaLibraryService/);
assert.match(read("res/xml/automotive_app_desc.xml"), /<uses name="media"\/>/);
assert.match(service, /class PlaybackService : MediaLibraryService\(\)/);
assert.match(service, /MediaLibrarySession\.Builder\(this, player, autoLibrary\)/);
assert.match(browser, /setup_complete/);
assert.match(browser, /local_enabled/);
assert.match(browser, /LibraryRepository\.scan\(context\) else CloudLibrary\.fetch\(scope\.token\)/);
assert.match(browser, /scope\(\) == data\.scope/);
assert.match(browser, /CloudPlaybackCache\.mediaUri\(song\)/);
assert.match(browser, /if \(own\(controller\)\) return super\.onAddMediaItems/);
assert.match(browser, /checkSignatures/);
assert.match(browser, /requestMetadata\.searchQuery/);
assert.match(browser, /CloudCollectionMerge\.addHistory/);
// Phone, background playback and the car all use one service-owned writer.
const activity = read("java/com/wrld/player/MainActivity.kt");
assert.match(service, /if \(!restoring && player\.isPlaying &&/);
assert.match(service, /scope\.cloud && ::autoLibrary\.isInitialized/);
assert.match(service, /autoLibrary\.recordCloudHistory\(item\.mediaId, syncToken\)/);
assert.match(service, /else if \(!scope\.cloud\) history\.record/);
assert.doesNotMatch(activity, /CloudCollectionMerge\.addHistory|lastCloudPlayedId/);
assert.doesNotMatch(browser, /carScope|recordCarHistory/);
assert.match(browser, /token\.matches\(Regex\("gacct_\[a-f0-9\]\{64\}"\)\)/);
assert.match(browser, /scope\(\) == account &&\s+CloudSecrets\.googleProfile/);
assert.match(browser, /historyQueue\.acknowledge\(batch\)/);
assert.match(browser, /catch \(conflict: CloudSync\.Conflict\) \{ current = conflict\.current \}/);
assert.match(browser, /historyRetryAt = SystemClock\.elapsedRealtime\(\) \+ 30_000L/);
assert.match(activity, /snapshot\.revision < cloudCollectionsRevision/);
assert.match(activity, /CloudSecrets\.read\(this\) != token/);
assert.match(service, /autoLibrary\.flushCloudHistory\(\)/);
assert.match(browser, /PlaybackService\.rollingShuffle\?\.cancel\(\)/);
console.log("Android Auto manifest, shared player, source and account gating, metadata lookup, trusted controllers, and history passed.");

assert.match(manifest, /com\.google\.android\.gms\.car\.application\.theme/);
assert.match(browser, /prepareForController\(library, data\.tree\.favoriteIds/);
assert.match(browser, /CloudCollectionMerge\.setLike\(current\.data, id, enabled\)/);
assert.match(browser, /setMediaButtonPreferences/);
assert.match(browser, /WrldCarArtwork\.uri\(context, node\.artworkId, node\.favorite\)/);

// Phone state must not depend on Android Auto's compatibility session.
assert.match(browser, /if \(!trusted\(controller\)\) return MediaSession\.ConnectionResult\.reject\(\)/);
assert.match(browser, /\.setAvailablePlayerCommands\(MediaSession\.ConnectionResult\.DEFAULT_PLAYER_COMMANDS\)/);
assert.match(browser, /MediaSession\.ConnectionResult\.DEFAULT_SESSION_AND_LIBRARY_COMMANDS\.buildUpon\(\)/);
assert.match(browser, /if \(own\(controller\)\) commands\.add\(notificationShuffle\)/);
assert.doesNotMatch(browser, /super\.onConnect\(session, controller\)/);
assert.match(browser, /if \(carControllers\.isEmpty\(\)\) return/);
assert.match(browser, /onPostConnect[\s\S]*?com\.google\.android\.projection\.gearhead/);
assert.match(browser, /onDisconnected[\s\S]*?carControllers\.remove/);
assert.match(browser, /main\.post \{[\s\S]*?session\.setMediaButtonPreferences/);
assert.match(service, /internal fun phonePlayer\(\): Player\? = instance\?\.activePlayer/);
assert.match(service, /phonePlaybackObserver\?\.invoke\(events\)/);
assert.match(activity, /private fun phonePlayer\(\): Player\? = PlaybackService\.phonePlayer\(\)/);
assert.match(activity, /private fun sendPlayerState\(\) \{[\s\S]*?val player = phonePlayer\(\)/);
assert.match(activity, /private fun sendQueue\(\) \{[\s\S]*?val player = phonePlayer\(\)/);
assert.match(activity, /PlaybackService\.phonePlaybackObserver = phonePlaybackObserver/);
assert.match(activity, /PlaybackService\.phonePlaybackObserver === phonePlaybackObserver/);
assert.match(activity, /fun togglePlay\(\)[\s\S]*?val player = phonePlayer\(\)/);
console.log("Phone now-playing state and controls use the service player; car controls are gated on a connected car.");

// Give the platform notification real, known song lengths before buffering.
const remotePlayback = read("java/com/wrld/player/CloudPlaybackLink.kt");
const resume = read("java/com/wrld/player/PlaybackResumeStore.kt");
assert.match(activity, /\.setDurationMs\(song\.durationMs\.takeIf \{ it > 0L \}\)/);
assert.match(browser, /\.setDurationMs\(song\.durationMs\.takeIf \{ it > 0L \}\)/);
assert.match(remotePlayback, /\.setDurationMs\(s\.durationMs\.takeIf \{ it > 0L \}\)/);
assert.match(resume, /\.put\("durationMs", item\.mediaMetadata\.durationMs \?: 0L\)/);
assert.match(resume, /\.setDurationMs\(row\.optLong\("durationMs", 0L\)\.takeIf \{ it > 0L \}\)/);
console.log("Known track duration is included in phone, car, synced and restored media metadata.");

// System media controls must not mutate the Activity's compatibility controller.
assert.match(browser, /session\.mediaNotificationControllerInfo/);
assert.doesNotMatch(browser, /session\.setAvailableCommands\(controller,/);
assert.match(browser, /session\.setMediaButtonPreferences\(controller, buttons\)/);
assert.doesNotMatch(browser, /session\.setMediaButtonPreferences\(emptyList\(\)\)/);
assert.match(browser, /\.setSessionCommand\(notificationShuffle\)/);
assert.match(browser, /controller != session\.mediaNotificationControllerInfo/);
assert.match(browser, /shuffle\.start\(library, data\.tree\.favoriteIds, chance, PlaybackService\.recentShuffleIds\(\)\)/);
assert.match(browser, /data\.scope != requestedScope/);
console.log("Notification controls use isolated controller preferences, verified account and the rolling shuffle queue.");

// All playing-item builders use one identical monochrome artwork URI; browse nodes keep their artwork.
const artwork = read("java/com/wrld/player/WrldCarArtwork.kt");
assert.match(artwork, /fun nowPlayingUri\(context: Context\): Uri[\s\S]*?appendPath\("now-playing"\)\.appendPath\("plain"\)/);
assert.match(artwork, /if \(isNowPlaying\(uri\)\) return Bitmap\.createBitmap[\s\S]*?eraseColor\(Color\.rgb\(24, 24, 24\)\)/);
assert.match(activity, /setArtworkUri\(WrldCarArtwork\.nowPlayingUri\(this@MainActivity\)\)/);
assert.match(browser, /setArtworkUri\(WrldCarArtwork\.nowPlayingUri\(context\)\)/);
assert.match(remotePlayback, /setArtworkUri\(WrldCarArtwork\.nowPlayingUri\(context\)\)/);
assert.match(resume, /setArtworkUri\(WrldCarArtwork\.nowPlayingUri\(context\)\)/);
assert.match(browser, /WrldCarArtwork\.uri\(context, node\.artworkId, node\.favorite\)/);
console.log("Now-playing artwork is constant and neutral across phone, car, sync and restored queues; browse artwork remains separate.");

// App-owned notification glyphs are pure white; Android owns the system tint.
assert.match(browser, /setCustomIconResId\(R\.drawable\.ic_notification_shuffle\)/);
assert.match(read("res/drawable/ic_notification_shuffle.xml"), /strokeColor="#FFFFFF"/);
assert.match(read("res/drawable/ic_car_heart.xml"), /strokeColor="#FFFFFF"/);
assert.match(read("res/drawable/ic_car_heart_filled.xml"), /fillColor="#FFFFFF"/);

// Keep the neutral main album art, and offer an independent platform display icon URI.
assert.match(artwork, /fun thumbnailExtras\(context: Context, id: String\): Bundle/);
assert.match(artwork, /METADATA_KEY_DISPLAY_ICON_URI,\s*uri\(context, id\)\.toString\(\)/);
assert.match(activity, /setExtras\(WrldCarArtwork\.thumbnailExtras\(this@MainActivity, song\.id\)\)/);
assert.match(browser, /setExtras\(WrldCarArtwork\.thumbnailExtras\(context, song\.id\)\)/);
assert.match(remotePlayback, /setExtras\(WrldCarArtwork\.thumbnailExtras\(context, id\)\)/);
assert.match(resume, /setExtras\(WrldCarArtwork\.thumbnailExtras\(context, id\)\)/);
assert.match(service, /Platform separate thumbnail:/);
console.log("Independent display thumbnail metadata is supplied without replacing the neutral album art.");

const carLogo = read("res/drawable/ic_car_wrld.xml");
const launcherLogo = read("res/drawable/ic_wrld.xml");
assert.match(manifest, /androidx\.car\.app\.TintableAttributionIcon" android:resource="@drawable\/ic_car_wrld"/);
assert.ok(carLogo.includes("M21.24,48.11 L24.77,52.21") && launcherLogo.includes("M21.24,48.11 L24.77,52.21"));
assert.ok(!carLogo.includes("M3,5 L7.5,19"));
console.log("Android Auto attribution uses the existing launcher constellation.");
