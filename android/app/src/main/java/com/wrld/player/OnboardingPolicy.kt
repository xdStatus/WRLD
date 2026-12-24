package com.wrld.player

/** Persist setup in native preferences, not in the WebView or the cloud. */
internal data class PlayerSetup(val complete: Boolean, val localEnabled: Boolean) {
    fun stage(googleSignedIn: Boolean): String = when {
        !complete && !googleSignedIn -> "signin"
        !complete -> "sources"
        !localEnabled && !googleSignedIn -> "signin"
        else -> ""
    }

    fun canFinish(googleSignedIn: Boolean): Boolean = !complete && googleSignedIn

    fun canUseSource(value: String): Boolean =
        complete && (value == "cloud" || value == "device" && localEnabled)

    companion object {
        // Do not interrupt or change the source choices of existing app users.
        fun initial(existingInstallation: Boolean): PlayerSetup =
            if (existingInstallation) PlayerSetup(complete = true, localEnabled = true)
            else PlayerSetup(complete = false, localEnabled = false)
    }
}
