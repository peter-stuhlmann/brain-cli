package brain.jetbrains.core

import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

/** The selection and the questions held for it, without a server. */
class SelectionWatchTest {
    private val scheduler = Executors.newSingleThreadScheduledExecutor()
    private val reads = AtomicInteger()
    @Volatile private var view = EditorView(emptyList(), null)
    @Volatile private var failure: Exception? = null
    private val watch = SelectionWatch({
        reads.incrementAndGet()
        failure?.let { throw it }
        view
    }, scheduler, 10)
    private val exchange = Exchange(HttpRequest("GET", "/", emptyMap(), ByteArray(0), false), java.io.OutputStream.nullOutputStream()) {}
    private val answers = CopyOnWriteArrayList<Pair<SelectionWatch.Snapshot, Boolean>>()

    @AfterEach
    fun stop() {
        scheduler.shutdownNow()
    }

    private fun hold(since: Double?, timeoutMs: Long = 5_000) = watch.waitForChange(since, timeoutMs, exchange) { snapshot, changed -> answers.add(snapshot to changed) }

    @Test
    fun `tells only what brain sees, and counts a revision only when that changed`() {
        assertEquals(SelectionWatch.Snapshot(mapOf("openFiles" to emptyList<String>()), 1), watch.now())
        view = EditorView(listOf("/a.ts"), FrontFile("/a.ts", Span(1, 2, 1, 2), ""))
        assertEquals(SelectionWatch.Snapshot(mapOf("openFiles" to listOf("/a.ts"), "file" to "/a.ts"), 2), watch.now())
        // Another place of the cursor is no change.
        view = EditorView(listOf("/a.ts"), FrontFile("/a.ts", Span(0, 1, 0, 1), ""))
        assertEquals(2, watch.now().revision)
        view = EditorView(listOf("/a.ts"), FrontFile("/a.ts", Span(0, 0, 1, 0), "zero\n"))
        assertEquals(mapOf("openFiles" to listOf("/a.ts"), "file" to "/a.ts", "text" to "zero\n", "startLine" to 1, "endLine" to 1), watch.now().selection)
    }

    @Test
    fun `looks once the cursor has settled, and goes on when the IDE could not be asked`() {
        failure = IllegalStateException("busy")
        watch.mayHaveChanged()
        watch.mayHaveChanged()
        until("the IDE to be asked") { reads.get() == 1 }
        failure = null
        view = EditorView(listOf("/b.ts"), null)
        watch.mayHaveChanged()
        until("the change to be seen") { reads.get() == 2 }
        assertEquals(2, watch.now().revision)
    }

    @Test
    fun `answers at once a client that does not know the revision, else on a change or when the time is up`() {
        hold(null)
        hold(7.0)
        assertEquals(listOf(true, true), answers.map { it.second })
        hold(1.0)
        assertEquals(1, watch.waiting)
        view = EditorView(listOf("/c.ts"), null)
        watch.mayHaveChanged()
        until("the held question to be answered") { answers.size == 3 }
        assertEquals(SelectionWatch.Snapshot(mapOf("openFiles" to listOf("/c.ts")), 2) to true, answers[2])
        hold(2.0, timeoutMs = 20)
        until("the time to run out") { answers.size == 4 }
        assertEquals(false, answers[3].second)
        assertEquals(0, watch.waiting)
    }

    @Test
    fun `answers every held question when it stops, and holds none after`() {
        hold(1.0)
        hold(1.0)
        watch.stop()
        assertEquals(listOf(false, false), answers.map { it.second })
        watch.stop()
        hold(1.0)
        watch.mayHaveChanged()
        assertEquals(listOf(false, false, true), answers.map { it.second })
        assertEquals(0, watch.waiting)
    }

    @Test
    fun `stops while it waits for the cursor to settle`() {
        watch.mayHaveChanged()
        watch.stop()
        Thread.sleep(30)
        assertEquals(0, reads.get())
    }
}
