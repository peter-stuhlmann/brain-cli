package brain.jetbrains.core

import java.util.concurrent.CompletableFuture

/**
 * The proposed changes that wait for the user, by id. Each is settled once, whoever is
 * first: the user in the IDE, brain taking it back, brain going away, or the window
 * closing. Settling takes the diff out of the IDE.
 */
class PendingDiffs(private val editor: EditorApi) {
    private val diffs = LinkedHashMap<String, CompletableFuture<Outcome>>()

    /** Takes a diff in; refused when one with the same id waits already. */
    fun register(id: String): CompletableFuture<Outcome> =
        synchronized(diffs) {
            if (diffs.containsKey(id)) throw RequestProblem(409, "A diff with the id \"$id\" is open already.")
            CompletableFuture<Outcome>().also { diffs[id] = it }
        }

    fun isPending(id: String): Boolean = synchronized(diffs) { diffs.containsKey(id) }

    /** Settles a diff; false when it was settled before or never there. */
    fun decide(id: String, outcome: Outcome): Boolean {
        val decided = synchronized(diffs) { diffs.remove(id) } ?: return false
        decided.complete(outcome)
        editor.closeDiff(id)
        return true
    }

    /** Settles every diff as closed, as when the window closes. */
    fun closeAll() {
        for (id in synchronized(diffs) { diffs.keys.toList() }) decide(id, Outcome.CLOSED)
    }
}
