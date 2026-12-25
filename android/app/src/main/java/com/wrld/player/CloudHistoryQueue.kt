package com.wrld.player

/** One account's unsent history, oldest first. Owned by the playback service's
 * main looper. Acknowledging a batch must not discard a newer play of the same
 * song that arrived during its network request. No credentials are stored here. */
internal class CloudHistoryQueue {
    private val pending = linkedMapOf<String, Long>()
    private var sequence = 0L
    private var lastId = ""
    val hasPending: Boolean get() = pending.isNotEmpty()

    fun record(id: String) {
        if (!id.matches(Regex("r2_[a-f0-9]{24}")) || id == lastId) return
        lastId = id
        pending.remove(id)
        pending[id] = ++sequence
        if (pending.size > 500) pending.remove(pending.keys.first())
    }

    fun batch(): List<Pair<String, Long>> = pending.map { it.key to it.value }

    fun acknowledge(batch: List<Pair<String, Long>>) {
        batch.forEach { (id, version) -> if (pending[id] == version) pending.remove(id) }
    }

    fun clear() {
        pending.clear()
        lastId = ""
        // Sequence numbers stay unique across account/source changes.
    }
}
