package brain.jetbrains.core

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.util.concurrent.TimeUnit

/** The selection, the problems and opening a file, as brain asks for them. */
class BridgeEditorTest : BridgeFixture() {
    private fun selection(bridge: Bridge) = get(bridge, "/selection").json()

    @Test
    fun `tells the file in front, the selected text with lines counted from 1, and the open files`() {
        val (fake, bridge) = started()
        val file = write("src/app.ts", "zero\none\ntwo\nthree\nfour\n")
        val other = write("src/other.ts", "")
        fake.front(file, Span(1, 1, 3, 2), "ne\ntwo\nth", open = listOf(other, file))
        assertEquals(
            mapOf("selection" to mapOf("openFiles" to listOf(other, file), "file" to file, "text" to "ne\ntwo\nth", "startLine" to 2.0, "endLine" to 4.0), "revision" to 2.0),
            selection(bridge),
        )
    }

    @Test
    fun `leaves text and lines out when nothing is selected, and the file when none is in front`() {
        val (fake, bridge) = started()
        assertEquals(mapOf("openFiles" to emptyList<String>()), selection(bridge)["selection"])
        val file = write("a.ts", "one\ntwo\n")
        fake.front(file, Span(1, 2, 1, 2))
        assertEquals(mapOf("openFiles" to listOf(file), "file" to file), selection(bridge)["selection"])
    }

    @Test
    fun `holds a question until the selection changes or the time is up`() {
        val (fake, bridge) = started()
        val file = write("app.ts", "zero\none\n")
        fake.front(file)
        val ask = { query: String -> get(bridge, "/selection/wait$query").json() }

        // Without `since` the client knows nothing yet: answered at once.
        val first = ask("")
        val revision = first["revision"] as Double
        assertEquals(mapOf("selection" to mapOf("openFiles" to listOf(file), "file" to file), "revision" to revision, "changed" to true), first)

        val began = System.currentTimeMillis()
        assertEquals(first + ("changed" to false), ask("?since=${revision.toInt()}&timeout=120"))
        assertTrue(System.currentTimeMillis() - began >= 100)

        val held = Raw.later(bridge.port, "/selection/wait?since=${revision.toInt()}&timeout=5000", bridge.token)
        until("the question to be held") { bridge.selection.waiting == 1 }
        fake.front(file, Span(0, 0, 0, 4), "zero")
        bridge.selection.mayHaveChanged()
        val changed = held.get(5, TimeUnit.SECONDS).json()
        assertEquals(mapOf("openFiles" to listOf(file), "file" to file, "text" to "zero", "startLine" to 1.0, "endLine" to 1.0), changed["selection"])
        assertEquals(listOf(revision + 1, true), listOf(changed["revision"], changed["changed"]))

        // A client that is behind is answered at once; one that names no number, or a negative time, too.
        assertEquals(revision + 1, ask("?since=${revision.toInt()}&timeout=5000")["revision"])
        assertEquals(false, ask("?since=${(revision + 1).toInt()}&timeout=-5")["changed"])
    }

    @Test
    fun `holds a question for the usual time when the client names none, or none that is a number`() {
        val (fake, bridge) = started()
        val now = selection(bridge)["revision"] as Double
        val held = listOf("", "&timeout=soon", "&timeout=Infinity").map { Raw.later(bridge.port, "/selection/wait?since=${now.toInt()}$it", bridge.token) }
        until("the questions to be held") { bridge.selection.waiting == 3 }
        fake.front(write("a.ts", ""))
        bridge.selection.mayHaveChanged()
        for (answer in held) assertEquals(listOf(now + 1, true), answer.get(5, TimeUnit.SECONDS).json().let { listOf(it["revision"], it["changed"]) })
    }

    @Test
    fun `gives up a held question when the client goes away, and answers every one when it stops`() {
        val (_, bridge) = started()
        val now = (selection(bridge)["revision"] as Double).toInt()
        val socket = java.net.Socket("127.0.0.1", bridge.port)
        socket.getOutputStream().write("GET /selection/wait?since=$now HTTP/1.1\r\nHost: 127.0.0.1:${bridge.port}\r\nAuthorization: Bearer ${bridge.token}\r\n\r\n".toByteArray())
        until("the question to be held") { bridge.selection.waiting == 1 }
        socket.close()
        until("the question to be given up") { bridge.selection.waiting == 0 }

        val held = Raw.later(bridge.port, "/selection/wait?since=$now", bridge.token)
        until("the next question to be held") { bridge.selection.waiting == 1 }
        bridge.stop()
        assertEquals(false, held.get(5, TimeUnit.SECONDS).json()["changed"])
    }

    @Test
    fun `tells the problems of all files or of one, counted from 1, without empty sources and codes`() {
        val fake = FakeEditor(listOf(work.toString()))
        val first = file("a b.ts")
        val second = file("b.ts")
        fake.problems = listOf(
            Problem(first, 2, 4, Severity.ERROR, "Type mismatch", source = "PhpStorm", code = "PhpTypeInspection"),
            Problem(first, 0, 0, Severity.WARNING, "Unused", source = "", code = ""),
            Problem(second, 9, 1, Severity.INFO, "Note"),
            Problem(second, 10, 0, Severity.HINT, "Could be shorter"),
        )
        val (_, bridge) = started(fake)
        assertEquals(
            listOf(
                mapOf("file" to first, "line" to 3.0, "column" to 5.0, "severity" to "error", "message" to "Type mismatch", "source" to "PhpStorm", "code" to "PhpTypeInspection"),
                mapOf("file" to first, "line" to 1.0, "column" to 1.0, "severity" to "warning", "message" to "Unused"),
                mapOf("file" to second, "line" to 10.0, "column" to 2.0, "severity" to "info", "message" to "Note"),
                mapOf("file" to second, "line" to 11.0, "column" to 1.0, "severity" to "hint", "message" to "Could be shorter"),
            ),
            get(bridge, "/diagnostics").json()["diagnostics"],
        )
        val encoded = java.net.URLEncoder.encode(second, Charsets.UTF_8)
        assertEquals(2, (get(bridge, "/diagnostics?file=$encoded").json()["diagnostics"] as List<*>).size)
        assertEquals(emptyList<Any>(), get(bridge, "/diagnostics?file=${java.net.URLEncoder.encode(file("clean.ts"), Charsets.UTF_8)}").json()["diagnostics"])
        assertEquals(400, get(bridge, "/diagnostics?file=a.ts").status)
    }

    @Test
    fun `ranks the severities of the IDE as brain knows them`() {
        assertEquals(
            listOf(Severity.ERROR, Severity.ERROR, Severity.WARNING, Severity.INFO, Severity.HINT),
            listOf(500, 400, 300, 200, 100).map { Severity.ranked(it, error = 400, warning = 300, weakWarning = 200) },
        )
    }

    @Test
    fun `brings a file to the front, at a line when one is given`() {
        val (fake, bridge) = started()
        val file = write("src/app.ts", "one\ntwo\nthree\n")
        assertEquals(mapOf("opened" to true), post(bridge, "/open", mapOf("file" to file)).json())
        post(bridge, "/open", mapOf("file" to file, "line" to 3, "other" to null))
        post(bridge, "/open", mapOf("file" to file, "line" to null))
        assertEquals(listOf(file to null, file to 3, file to null), fake.opened.toList())
    }

    @Test
    fun `says so when the file does not exist, is a folder, or the line is none`() {
        val (fake, bridge) = started()
        val missing = file("missing.ts")
        assertEquals(listOf(404.0, mapOf("error" to "There is no file $missing.")), post(bridge, "/open", mapOf("file" to missing)).let { listOf(it.status.toDouble(), it.json()) })
        assertEquals(mapOf("error" to "${work} is a folder, not a file."), post(bridge, "/open", mapOf("file" to work.toString())).json())
        assertEquals(mapOf("error" to "\"line\" must be a line number, counted from 1."), post(bridge, "/open", mapOf("file" to write("a.ts", ""), "line" to 0)).json())
        assertEquals(400, post(bridge, "/open", mapOf("file" to "a.ts")).status)
        fake.openFailure = IllegalStateException("The project is closing.")
        assertEquals(listOf(500.0, mapOf("error" to "The project is closing.")), post(bridge, "/open", mapOf("file" to write("b.ts", ""))).let { listOf(it.status.toDouble(), it.json()) })
        assertEquals(emptyList<Any>(), fake.opened.toList())
    }
}
