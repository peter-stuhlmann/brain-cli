package brain.jetbrains.core

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.io.File
import java.net.Socket
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/** A proposed change: shown, decided by the user, taken back by brain, or left when brain goes away. */
class BridgeDiffTest : BridgeFixture() {
    private fun propose(bridge: Bridge, body: Map<String, Any?>, received: ((String) -> Unit)? = null): CompletableFuture<Answer> =
        Raw.later(bridge.port, "/diff", bridge.token, Json.write(body), received)

    private fun decision(answer: CompletableFuture<Answer>): Map<String, Any?> = answer.get(5, TimeUnit.SECONDS).json()

    @Test
    fun `shows the file against the proposed content, and reports an accepted change without writing it`() {
        val (fake, bridge) = started()
        val file = write("src/app.ts", "old\n")
        val answer = propose(bridge, mapOf("id" to "one", "file" to file, "proposed" to "new\n", "title" to "Edit app.ts"))
        until("the diff to open") { fake.shown.size == 1 }
        assertEquals(DiffView("one", file, "new\n", "Edit app.ts", isNew = false), fake.shown[0].diff)
        fake.press(Outcome.ACCEPTED)
        assertEquals(mapOf("id" to "one", "outcome" to "accepted", "content" to "new\n"), decision(answer))
        assertEquals(emptyList<Any>(), fake.shown.toList())
        assertEquals("old\n", File(file).readText())
    }

    @Test
    fun `reports a rejected change, with a title of its own when brain names none`() {
        val (fake, bridge) = started()
        val file = write("a.ts", "old\n")
        val answer = propose(bridge, mapOf("id" to "two", "file" to file, "proposed" to "new\n", "title" to " "))
        until("the diff to open") { fake.shown.size == 1 }
        assertEquals("a.ts (brain)", fake.shown[0].diff.title)
        fake.press(Outcome.REJECTED)
        assertEquals(mapOf("id" to "two", "outcome" to "rejected"), decision(answer))
        assertEquals(listOf("two"), fake.closedDiffs.toList())
    }

    @Test
    fun `counts as closed when the user closes it, and shows a new file against nothing`() {
        val (fake, bridge) = started()
        val file = file("new/file.ts")
        val answer = propose(bridge, mapOf("file" to file, "proposed" to "export {};\n"))
        until("the diff to open") { fake.shown.size == 1 }
        val shown = fake.shown[0]
        assertTrue(shown.diff.isNew)
        assertTrue(Regex("[0-9a-f-]{36}").matches(shown.diff.id))
        assertEquals("file.ts (brain)", shown.diff.title)
        shown.decide(Outcome.CLOSED)
        shown.decide(Outcome.ACCEPTED)
        assertEquals(mapOf("id" to shown.diff.id, "outcome" to "closed"), decision(answer))
        assertFalse(File(file).exists())
    }

    @Test
    fun `can be taken back by its id, and keeps the waiting request alive with blanks`() {
        val (fake, bridge) = started()
        val file = write("a.ts", "old\n")
        val blanks = AtomicInteger()
        val waiting = propose(bridge, mapOf("id" to "first", "file" to file, "proposed" to "new\n")) { body -> blanks.set(body.takeWhile { it == ' ' }.length) }
        until("the diff to open") { fake.shown.size == 1 }
        val twice = post(bridge, "/diff", mapOf("id" to "first", "file" to file, "proposed" to "other\n"))
        until("three signs of life") { blanks.get() >= 3 }
        val closed = post(bridge, "/diff/close", mapOf("id" to "first")).json()
        val again = post(bridge, "/diff/close", mapOf("id" to "first")).json()
        val other = post(bridge, "/diff/close", mapOf("id" to 5)).json()
        val answer = waiting.get(5, TimeUnit.SECONDS)

        assertEquals(409, twice.status)
        assertEquals(mapOf("error" to "A diff with the id \"first\" is open already."), twice.json())
        assertEquals(listOf(mapOf("closed" to true), mapOf("closed" to false), mapOf("closed" to false)), listOf(closed, again, other))
        assertEquals(200, answer.status)
        assertTrue(Regex("^ {3,}\\{.*").matches(answer.body), answer.body)
        assertEquals(mapOf("id" to "first", "outcome" to "closed"), answer.json())
        assertEquals(emptyList<Any>(), fake.shown.toList())
    }

    @Test
    fun `is taken back when the connection of brain breaks, without a word from brain`() {
        val (fake, bridge) = started()
        val body = Json.write(mapOf("file" to write("a.ts", "old\n"), "proposed" to "new\n")).toByteArray()
        val socket = Socket("127.0.0.1", bridge.port)
        socket.getOutputStream().write("POST /diff HTTP/1.1\r\nHost: 127.0.0.1:${bridge.port}\r\nAuthorization: Bearer ${bridge.token}\r\nContent-Length: ${body.size}\r\n\r\n".toByteArray() + body)
        until("the diff to open") { fake.shown.size == 1 }
        val id = fake.shown[0].diff.id
        socket.close()
        until("the diff to close") { fake.shown.isEmpty() }
        assertEquals(listOf(id), fake.closedDiffs.toList())
    }

    @Test
    fun `is closed again when brain takes it back while the IDE is still opening it`() {
        val fake = FakeEditor(listOf(work.toString()))
        val gate = CountDownLatch(1)
        fake.diffGate = gate
        val (_, bridge) = started(fake)
        val answer = propose(bridge, mapOf("id" to "slow", "file" to write("a.ts", "old\n"), "proposed" to "new\n"))
        until("the IDE to be asked for the diff") { fake.diffRequests.get() == 1 }
        assertEquals(mapOf("closed" to true), post(bridge, "/diff/close", mapOf("id" to "slow")).json())
        assertEquals(listOf("slow"), fake.closedDiffs.toList())
        // The diff comes up after brain took it back, and is taken away again.
        gate.countDown()
        assertEquals(mapOf("id" to "slow", "outcome" to "closed"), decision(answer))
        until("the late diff to close") { fake.shown.isEmpty() }
        assertEquals(listOf("slow", "slow"), fake.closedDiffs.toList())
    }

    @Test
    fun `counts as closed when the window closes`() {
        val (fake, bridge) = started()
        val first = propose(bridge, mapOf("id" to "a", "file" to write("a.ts", "old\n"), "proposed" to "new\n"))
        val second = propose(bridge, mapOf("id" to "b", "file" to write("b.ts", "old\n"), "proposed" to "new\n"))
        until("both diffs to open") { fake.shown.size == 2 }
        bridge.stop()
        assertEquals(listOf("closed", "closed"), listOf(decision(first)["outcome"], decision(second)["outcome"]))
        assertEquals(emptyList<Any>(), fake.shown.toList())
    }

    @Test
    fun `refuses a diff without content, with a relative path or with an id that is no plain name`() {
        val (fake, bridge) = started()
        val file = write("a.ts", "old\n")
        val ask = { body: Map<String, Any?> -> post(bridge, "/diff", body) }
        assertEquals(mapOf("error" to "\"proposed\" must be the new content of the file."), ask(mapOf("file" to file)).json())
        assertEquals(400, ask(mapOf("file" to file, "proposed" to 5)).status)
        assertEquals(400, ask(mapOf("file" to "a.ts", "proposed" to "new")).status)
        assertEquals(400, ask(mapOf("id" to "../x", "file" to file, "proposed" to "new")).status)
        assertEquals(0, fake.diffRequests.get())
    }

    @Test
    fun `says so when the IDE cannot show it, and keeps nothing of it`() {
        val fake = FakeEditor(listOf(work.toString()))
        fake.diffFailure = IllegalStateException("no window")
        val (_, bridge) = started(fake)
        val file = write("a.ts", "old\n")
        val answer = post(bridge, "/diff", mapOf("id" to "x", "file" to file, "proposed" to "new\n"))
        assertEquals(listOf(500.0, mapOf("error" to "The diff could not be shown: no window")), listOf(answer.status.toDouble(), answer.json()))
        // The same id can be used again: the failed one is gone.
        fake.diffFailure = null
        val retry = propose(bridge, mapOf("id" to "x", "file" to file, "proposed" to "new\n"))
        until("the diff to open") { fake.shown.size == 1 }
        fake.press(Outcome.ACCEPTED)
        assertEquals("accepted", decision(retry)["outcome"])
    }
}
