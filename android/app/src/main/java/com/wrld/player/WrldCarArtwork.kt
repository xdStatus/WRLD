package com.wrld.player

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.RadialGradient
import android.graphics.Shader
import android.graphics.Paint
import android.graphics.Path
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.os.Bundle
import java.io.FileNotFoundException
import java.security.MessageDigest
import kotlin.random.Random

/** Public read-only procedural art. No audio, catalog, account or file access.
 * Only a non-reversible seed and optional decorative heart travel to the host. */
class WrldCarArtwork : ContentProvider() {
    companion object {
        fun uri(context: Context, id: String, favorite: Boolean = false): Uri {
            val hash = MessageDigest.getInstance("SHA-256").digest(id.toByteArray(Charsets.UTF_8))
            val hex = "0123456789abcdef"
            val seed = buildString(16) { for (i in 0 until 8) {
                val b = hash[i].toInt() and 255
                append(hex[b shr 4]); append(hex[b and 15])
            } }
            return Uri.Builder().scheme("content").authority(context.packageName + ".carart")
                .appendPath(seed).appendPath(if (favorite) "heart" else "star")
                .appendQueryParameter("v", "2").build()
        }
        /** Same unpatterned neutral artwork for all current tracks. No song seed or user details. */
        fun nowPlayingUri(context: Context): Uri = Uri.Builder().scheme("content")
            .authority(context.packageName + ".carart")
            .appendPath("now-playing").appendPath("plain")
            .appendQueryParameter("v", "3").build()

        // Supply a distinct display-only thumbnail where platform/OEM clients
        // honor that field independently of the main album-art URI.
        fun thumbnailExtras(context: Context, id: String): Bundle = Bundle().apply {
            putString(android.media.MediaMetadata.METADATA_KEY_DISPLAY_ICON_URI,
                uri(context, id).toString())
        }

        private val seedPattern = Regex("[a-f0-9]{16}")

        // Chromatic nebula palettes are reserved for library browsing.
        // Keep the palette stable per browse item, independent of playback.
        private data class GalaxyPalette(val shadow: Int, val nebula: Int, val glow: Int)
        private val palettes = listOf(
            GalaxyPalette(0xFF160D32.toInt(), 0xFF49268D.toInt(), 0xFF9766E2.toInt()), // Violet
            GalaxyPalette(0xFF091731.toInt(), 0xFF214CA0.toInt(), 0xFF568DF0.toInt()), // Deep blue
            GalaxyPalette(0xFF06282B.toInt(), 0xFF12777E.toInt(), 0xFF65CEC9.toInt()), // Teal
            GalaxyPalette(0xFF0B251B.toInt(), 0xFF216B49.toInt(), 0xFF65C997.toInt()), // Emerald
            GalaxyPalette(0xFF2B0B1B.toInt(), 0xFF88294A.toInt(), 0xFFE06A8D.toInt()), // Crimson
            GalaxyPalette(0xFF17202C.toInt(), 0xFF52657E.toInt(), 0xFFB5C8E2.toInt())  // Lunar silver
        )
    }

    override fun onCreate() = true
    private fun isNowPlaying(uri: Uri) = uri.pathSegments == listOf("now-playing", "plain")
    private fun valid(uri: Uri) = isNowPlaying(uri) || (uri.pathSegments.size == 2 &&
        seedPattern.matches(uri.pathSegments[0]) && uri.pathSegments[1] in listOf("heart", "star"))
    override fun getType(uri: Uri): String? = if (valid(uri)) "image/png" else null
    override fun query(uri: Uri, projection: Array<out String>?, selection: String?,
                       selectionArgs: Array<out String>?, sortOrder: String?): Cursor? = null
    override fun insert(uri: Uri, values: ContentValues?): Uri? = throw UnsupportedOperationException()
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?): Int =
        throw UnsupportedOperationException()
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int =
        throw UnsupportedOperationException()

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        if (mode != "r" || !valid(uri)) throw FileNotFoundException()
        return openPipeHelper(uri, "image/png", null, uri) { output, _, _, _, _ ->
            ParcelFileDescriptor.AutoCloseOutputStream(output).use { stream ->
                val bitmap = render(uri)
                try { bitmap.compress(Bitmap.CompressFormat.PNG, 100, stream) }
                finally { bitmap.recycle() }
            }
        }
    }

    private fun render(uri: Uri): Bitmap {
        // SystemUI derives background and accents from session artwork. Give it
        // the identical achromatic image for every song, without stars or gradients.
        if (isNowPlaying(uri)) return Bitmap.createBitmap(256, 256, Bitmap.Config.ARGB_8888)
            .apply { eraseColor(Color.rgb(24, 24, 24)) }
        val random = Random(uri.pathSegments[0].take(8).toLong(16))
        val bmp = Bitmap.createBitmap(256, 256, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bmp)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG)
        val seed = uri.pathSegments[0]
        val palette = palettes[(seed.takeLast(8).toLong(16) % palettes.size).toInt()]
        val end = Color.rgb(9, 11, 15)
        // Draw the full-size decorative gradient for Android Auto browsing.
        paint.shader = LinearGradient(0f, 0f, 256f, 256f,
            intArrayOf(palette.nebula, palette.shadow, end),
            floatArrayOf(0f, .65f, 1f), Shader.TileMode.CLAMP)
        canvas.drawRect(0f, 0f, 256f, 256f, paint)
        paint.shader = RadialGradient(91f, 73f, 190f,
            intArrayOf(palette.glow, palette.nebula, Color.TRANSPARENT),
            floatArrayOf(0f, .42f, 1f), Shader.TileMode.CLAMP)
        canvas.drawRect(0f, 0f, 256f, 256f, paint)
        paint.shader = null
        repeat(52) {
            val alpha = random.nextInt(45, 140)
            paint.color = Color.argb(alpha, 220, 225, 235)
            canvas.drawCircle(random.nextFloat() * 256, random.nextFloat() * 256, random.nextFloat() * 1.3f + .35f, paint)
        }
        val points = List(9) { Pair(35 + random.nextFloat() * 186, 35 + random.nextFloat() * 186) }
        paint.strokeWidth = 1f
        paint.color = Color.argb(80, 220, 225, 235)
        points.zipWithNext().forEach { (a,b) -> canvas.drawLine(a.first, a.second, b.first, b.second, paint) }
        points.forEach { (x,y) ->
            paint.color = Color.argb(65, 210, 220, 235)
            canvas.drawCircle(x, y, 5f, paint)
            paint.color = Color.rgb(233, 237, 243)
            canvas.drawCircle(x, y, 2.2f, paint)
        }
        if (uri.pathSegments[1] == "heart") {
            paint.color = Color.rgb(9, 11, 15)
            canvas.drawCircle(226f, 226f, 19f, paint)
            paint.color = Color.rgb(75, 220, 137)
            val heart = Path().apply {
                moveTo(226f, 220f)
                cubicTo(215f, 209f, 205f, 225f, 226f, 237f)
                cubicTo(247f, 225f, 237f, 209f, 226f, 220f)
                close()
            }
            canvas.drawPath(heart, paint)
        }
        return bmp
    }
}
