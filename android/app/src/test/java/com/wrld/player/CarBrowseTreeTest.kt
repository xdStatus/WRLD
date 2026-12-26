package com.wrld.player

import org.junit.Assert.*
import org.junit.Test

class CarBrowseTreeTest {
    @Test fun entireLargeLibraryIsReachableWithoutPagination() {
        val tracks = (1..20_000).map { CarBrowseTree.Track("t$it", "A song ${it.toString().padStart(5, '0')}", "Artist") }
        val tree = CarBrowseTree(tracks, tracks.map { it.id }, emptyList(), emptyList())
        fun leaves(parent: String): List<CarBrowseTree.Node> {
            val children = tree.children(parent)!!
            assertTrue(children.size <= CarBrowseTree.LIMIT)
            return children.flatMap { if (it.playable) listOf(it) else leaves(it.id) }
        }
        assertEquals(5, tree.children(CarBrowseTree.ROOT)!!.size)
        assertEquals(CarBrowseTree.SHUFFLE, tree.children(CarBrowseTree.ROOT)!!.first().id)
        assertTrue(tree.children(CarBrowseTree.ROOT)!!.first().playable)
        assertTrue(leaves("all").first().favorite)
        assertEquals(20_000, leaves("all").size)
        assertEquals(20_000, leaves("liked").size)
        val selected = tree.selection(leaves("all")[12345].id)!!
        assertEquals(20_000, selected.ids.size)
        assertEquals(12345, selected.index)
    }

    @Test fun collectionsAndSearchOnlyResolveActiveCatalog() {
        val songs = listOf(CarBrowseTree.Track("a", "Blue Moon", "Test Artist"), CarBrowseTree.Track("b", "Night", "Test Artist"))
        val tree = CarBrowseTree(songs, listOf("missing", "b"), listOf(CarBrowseTree.Playlist("list|id", "Road", listOf("b", "a", "missing"))), listOf("a", "missing"))
        assertEquals("Night", tree.children("liked")!!.single().title)
        assertTrue(tree.children("liked")!!.single().favorite)
        assertFalse(tree.search("blue").single().favorite)
        assertEquals("b", tree.children("liked")!!.single().artworkId)
        val playlist = tree.children("playlists")!!.single()
        val items = tree.children(playlist.id)!!
        assertEquals(listOf("Night", "Blue Moon"), items.map { it.title })
        assertEquals(listOf("b", "a"), tree.selection(items.last().id)!!.ids)
        assertEquals(1, tree.selection(items.last().id)!!.index)
        assertEquals("Blue Moon", tree.search("blue test").single().title)
        assertNull(tree.selection("missing"))
        assertNull(tree.selection("track|liked|a"))
        assertNull(tree.children("page|bad|-1"))
        assertEquals("Blue Moon", tree.children("history")!!.single().title)
    }
}
