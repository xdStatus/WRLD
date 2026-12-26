package com.wrld.player

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.net.Uri
import android.os.ParcelFileDescriptor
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
                .appendPath(seed).appendPath(if (favorite) "heart" else "star").build()
        }
        private val seedPattern = Regex("[a-f0-9]{16}")
    }

    override fun onCreate() = true
    private fun valid(uri: Uri) = uri.pathSegments.size == 2 &&
        seedPattern.matches(uri.pathSegments[0]) && uri.pathSegments[1] in listOf("heart", "star")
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
        val random = Random(uri.pathSegments[0].take(8).toLong(16))
        val bmp = Bitmap.createBitmap(256, 256, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bmp)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG)
        canvas.drawColor(Color.rgb(9, 11, 15))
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
