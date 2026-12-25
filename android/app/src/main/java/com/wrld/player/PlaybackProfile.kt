package com.wrld.player

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.net.Uri
import androidx.media3.common.MediaItem
import androidx.media3.common.util.UnstableApi

/** Private namespaces; cloud credentials never appear in persisted playback data. */
@OptIn(UnstableApi::class)
internal data class PlaybackProfile(val key: String, val cloud: Boolean) {
    companion object {
        fun current(context: Context): PlaybackProfile? {
            val setup = context.getSharedPreferences("wrld-onboarding", Context.MODE_PRIVATE)
            if (!setup.getBoolean("setup_complete", false)) return null
            val prefs = context.getSharedPreferences("wrld-cloud", Context.MODE_PRIVATE)
            return when (prefs.getString("source", "cloud")) {
                "device" -> {
                    val permission = if (Build.VERSION.SDK_INT >= 33) Manifest.permission.READ_MEDIA_AUDIO
                        else Manifest.permission.READ_EXTERNAL_STORAGE
                    if (!setup.getBoolean("local_enabled", false) ||
                        context.checkSelfPermission(permission) != PackageManager.PERMISSION_GRANTED) null
                    else PlaybackProfile("device", false)
                }
                "cloud" -> CloudSecrets.read(context).takeIf { it.isNotBlank() }?.let {
                    // Google profile metadata was accepted by the authenticated
                    // Worker. A refreshed token for the same verified email
                    // keeps this device's listening records and shuffle memory.
                    val email = CloudSecrets.googleProfile(context)?.optString("email")
                        ?.trim()?.lowercase(java.util.Locale.ROOT).orEmpty()
                    val identity = if (email.isNotBlank()) "google:$email" else "credential:$it"
                    PlaybackProfile("cloud-" + CloudPlaybackPolicy.accountScope(identity), true)
                }
                else -> null
            }
        }
    }

    fun allows(item: MediaItem): Boolean {
        val uri = item.localConfiguration?.uri ?: return false
        val origin = Uri.parse(CloudLibrary.BASE_URL)
        return if (cloud) item.mediaId.startsWith("r2_") && uri.scheme == "https" &&
            uri.host == origin.host && uri.port == origin.port && uri.userInfo == null &&
            uri.encodedPath?.startsWith("/api/stream/") == true
        else !item.mediaId.startsWith("r2_") && uri.scheme == "content" && uri.authority == "media"
    }
}
