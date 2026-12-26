package com.wrld.player

import java.util.Base64
import java.util.Locale

/** A bounded, non-paginated car hierarchy. IDs are opaque to the host. */
internal class CarBrowseTree(
    tracks: List<Track>,
    likedIds: List<String>,
    playlists: List<Playlist>,
    historyIds: List<String>
) {
    data class Track(val id: String, val title: String, val artist: String)
    data class Playlist(val id: String, val name: String, val ids: List<String>)
    data class Node(val id: String, val title: String, val subtitle: String = "", val playable: Boolean = false, val artworkId: String = id, val favorite: Boolean = false)
    data class Selection(val ids: List<String>, val index: Int)
    companion object {
        const val ROOT = "wrld:auto"
        const val LIMIT = 40
        const val SHUFFLE = "shuffle-all"
        fun rootNodes() = listOf(Node(SHUFFLE, "Shuffle All", "Play your library", true), Node("liked", "Liked songs"), Node("playlists", "Playlists"), Node("all", "All songs"), Node("history", "History"))
        private fun encode(s: String) = Base64.getUrlEncoder().withoutPadding().encodeToString(s.toByteArray(Charsets.UTF_8))
        private fun decode(s: String) = try { String(Base64.getUrlDecoder().decode(s), Charsets.UTF_8) } catch (_: Exception) { "" }
        private fun bucket(title: String): String =
            title.trim().firstOrNull()?.uppercaseChar()?.takeIf { it in 'A'..'Z' }?.toString() ?: "#"
    }

    private val sorted = tracks.distinctBy { it.id }.sortedWith(compareBy<Track> { it.title.lowercase(Locale.ROOT) }.thenBy { it.id })
    private val byId = sorted.associateBy { it.id }
    private fun known(ids: List<String>) = ids.distinct().mapNotNull(byId::get)
    private val liked = known(likedIds)
    val favoriteIds = liked.map { it.id }.toSet()
    private val history = known(historyIds)
    private val lists = playlists.distinctBy { it.id }.associateBy { "list:" + encode(it.id) }
    private val buckets = sorted.groupBy { bucket(it.title) }
    private val roots = rootNodes()

    private fun matching(query: String): List<Track> {
        val normalized = query.trim().take(160).lowercase(Locale.ROOT)
        if (normalized.isEmpty()) return sorted
        val words = normalized.split(Regex("\\s+")).filter { it.isNotBlank() }
        return sorted.filter { t ->
            val text = (t.title + " " + t.artist).lowercase(Locale.ROOT)
            words.all { text.contains(it) }
        }.sortedBy { if (it.title.equals(normalized, true)) 0 else if (it.title.lowercase(Locale.ROOT).startsWith(normalized)) 1 else 2 }
    }
    private fun group(id: String): List<Track>? = when {
        id == "liked" -> liked
        id == "history" -> history
        id.startsWith("letter:") -> buckets[id.removePrefix("letter:")] ?: emptyList()
        id.startsWith("search:") -> matching(decode(id.removePrefix("search:")))
        id == "all-tracks" -> sorted
        id in lists -> known(lists.getValue(id).ids)
        else -> null
    }
    private fun leaf(track: Track, group: String) =
        Node("track|" + group + "|" + track.id, track.title, track.artist, true, track.id, track.id in favoriteIds)
    private fun bounded(parent: String, items: List<Node>): List<Node> =
        if (items.size <= LIMIT) items else items.indices.step(LIMIT).map { start ->
            val end = minOf(start + LIMIT, items.size)
            Node("page|" + encode(parent) + "|" + start, "${start + 1}–$end", items[start].title + " – " + items[end - 1].title)
        }.let { if (it.size <= LIMIT) it else bounded("pages:" + encode(parent), it) }

    private fun entries(parent: String): List<Node>? = when {
        parent == ROOT -> roots
        parent == "all" -> (('A'..'Z').map { it.toString() } + "#").filter { !buckets[it].isNullOrEmpty() }
            .map { Node("letter:$it", it, "${buckets.getValue(it).size} songs") }
        parent == "playlists" -> lists.map { (id, list) -> Node(id, list.name, "${known(list.ids).size} songs") }
        parent.startsWith("pages:") -> decode(parent.removePrefix("pages:")).takeUnless { it.startsWith("pages:") || it.startsWith("page|") }?.let(::entries)?.let { nodes ->
            nodes.indices.step(LIMIT).map { start ->
                val original = decode(parent.removePrefix("pages:"))
                val end = minOf(start + LIMIT, nodes.size)
                Node("page|" + encode(original) + "|" + start, "${start + 1}–$end", nodes[start].title + " – " + nodes[end - 1].title)
            }
        }
        else -> group(parent)?.map { leaf(it, parent) }
    }
    fun children(parent: String): List<Node>? {
        if (parent.startsWith("page|")) {
            val parts = parent.split('|')
            if (parts.size != 3) return null
            val original = decode(parts[1])
            if (original.startsWith("page|") || original.count { it == ':' } > 2) return null
            val start = parts[2].toIntOrNull() ?: return null
            val items = entries(original) ?: return null
            if (start < 0 || start >= items.size || start % LIMIT != 0) return null
            return items.drop(start).take(LIMIT)
        }
        return entries(parent)?.let { bounded(parent, it) }
    }
    fun search(query: String): List<Node> {
        val group = "search:" + encode(query.trim().take(160))
        return matching(query).take(LIMIT).map { leaf(it, group) }
    }
    fun selection(id: String): Selection? {
        val parts = id.split('|')
        if (parts.size == 3 && parts[0] == "track") {
            val tracks = group(parts[1]) ?: return null
            val index = tracks.indexOfFirst { it.id == parts[2] }
            if (index < 0) return null
            return Selection(tracks.map { it.id }, index)
        }
        if (id in byId) return Selection(sorted.map { it.id }, sorted.indexOfFirst { it.id == id })
        return null
    }
    fun item(id: String): Node? {
        if (id == ROOT) return Node(ROOT, "WRLD")
        if (id.startsWith("track|")) {
            val selected = selection(id) ?: return null
            val track = byId.getValue(selected.ids[selected.index])
            return Node(id, track.title, track.artist, true, track.id, track.id in favoriteIds)
        }
        return roots.firstOrNull { it.id == id }
            ?: entries("all")?.firstOrNull { it.id == id }
            ?: entries("playlists")?.firstOrNull { it.id == id }
            ?: if (children(id) != null) Node(id, "Songs") else null
    }
}
