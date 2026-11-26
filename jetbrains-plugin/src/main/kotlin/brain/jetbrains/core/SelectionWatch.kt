package brain.jetbrains.core

import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

/**
 * The selection as brain is told it, and the questions that wait for it to change.
 *
 * Every change gets the next revision, so that a client can ask for "anything after the
 * one I know" and is held until there is something. The IDE reports every move of the
 * cursor; they are collected for `settleMs`, so that dragging the mouse is one change
 * and not fifty, and a move that changes nothing brain sees is no change at all.
 *
 * The IDE is never asked while the lock is held: the adapter may have to wait for the
 * IDE's own thread, which may be busy reporting a move of the cursor right then.
 */
class SelectionWatch(
    private val read: () -> EditorView,
    private val scheduler: ScheduledExecutorService,
    private val settleMs: Long,
) {
    /** The selection as brain reads it, with its revision. */
    data class Snapshot(val selection: Map<String, Any?>, val revision: Int)

    private val lock = Any()
    private var revision = 1
    /** Nothing until the IDE is first asked, which the first question of brain does: starting the bridge needs no answer of the IDE. */
    private var published: Map<String, Any?> = selectionJson(EditorView(emptyList(), null))
    private var settle: ScheduledFuture<*>? = null
    private var stopped = false
    private val waiters = LinkedHashSet<Waiter>()

    /** The number of questions held right now. */
    val waiting: Int get() = synchronized(lock) { waiters.size }

    /** Called on every move of the cursor, and when files are opened or closed: looks at most once per `settleMs`. */
    fun mayHaveChanged() {
        synchronized(lock) {
            if (settle != null || stopped) return
            settle = scheduler.schedule(::settled, settleMs, TimeUnit.MILLISECONDS)
        }
    }

    private fun settled() {
        synchronized(lock) { settle = null }
        try {
            publish()
        } catch (failed: Exception) {
            // The IDE could not be asked right now (it is busy or closing); the next move asks again.
        }
    }

    /** Looks at the selection; when it is another one than the last time, it gets the next revision and those waiting are told. */
    private fun publish() {
        val selection = selectionJson(read())
        val woken = synchronized(lock) {
            if (selection == published) return
            published = selection
            revision += 1
            waiters.toList()
        }
        for (waiter in woken) waiter.wake(true)
    }

    /** The selection as it is right now, with its revision. */
    fun now(): Snapshot {
        publish()
        return snapshot()
    }

    private fun snapshot(): Snapshot = synchronized(lock) { Snapshot(published, revision) }

    /**
     * Answers at once when the client does not know the current revision (`since` is not
     * it), otherwise when the selection changes, or after `timeoutMs` with nothing changed.
     * `answer` is called once, with the snapshot and whether it changed.
     */
    fun waitForChange(since: Double?, timeoutMs: Long, exchange: Exchange, answer: (Snapshot, Boolean) -> Unit) {
        // Checked and held in one step: a change in between would otherwise go unseen.
        val waiter = synchronized(lock) {
            if (since != revision.toDouble() || stopped) null else Waiter(answer, timeoutMs).also { waiters.add(it) }
        }
        if (waiter == null) return answer(now(), true)
        exchange.onClose { waiter.wake(false) }
    }

    /** No more looking; every question held is answered with what there is. */
    fun stop() {
        val woken = synchronized(lock) {
            stopped = true
            settle?.cancel(false)
            settle = null
            waiters.toList()
        }
        for (waiter in woken) waiter.wake(false)
    }

    /** A question that is held. Made while the lock is held, so its time cannot run out before it is complete. */
    private inner class Waiter(private val answer: (Snapshot, Boolean) -> Unit, timeoutMs: Long) {
        private val timer: ScheduledFuture<*> = scheduler.schedule({ wake(false) }, timeoutMs, TimeUnit.MILLISECONDS)
        private var answered = false

        fun wake(changed: Boolean) {
            synchronized(lock) {
                if (answered) return
                answered = true
                waiters.remove(this)
            }
            timer.cancel(false)
            answer(snapshot(), changed)
        }
    }
}

/**
 * The selection as brain reads it: the open files, and the file in front. `text`,
 * `startLine` and `endLine` are only there when something is selected.
 */
fun selectionJson(view: EditorView): Map<String, Any?> {
    val selection = linkedMapOf<String, Any?>("openFiles" to view.openFiles)
    val front = view.front ?: return selection
    selection["file"] = front.path
    if (!front.selection.isEmpty) {
        val lines = lineRange(front.selection)
        selection["text"] = front.selectedText
        selection["startLine"] = lines.startLine
        selection["endLine"] = lines.endLine
    }
    return selection
}
