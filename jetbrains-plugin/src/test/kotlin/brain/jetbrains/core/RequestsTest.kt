package brain.jetbrains.core

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import java.io.File

class RequestsTest {
    private fun problem(block: () -> Unit): RequestProblem = assertThrows<RequestProblem> { block() }

    @Test
    fun `reads the token of a bearer header, and nothing else`() {
        assertEquals("abc", bearerToken("Bearer abc"))
        assertEquals("abc", bearerToken("  bearer   abc  "))
        assertEquals("", bearerToken("Bearer a b"))
        assertEquals("", bearerToken("Basic abc"))
        assertEquals("", bearerToken(null))
    }

    @Test
    fun `compares tokens of any length`() {
        assertTrue(sameToken("secret", "secret"))
        assertFalse(sameToken("secre", "secret"))
        assertFalse(sameToken("", "secret"))
    }

    @Test
    fun `answers only requests addressed to this machine by its own name and port`() {
        assertTrue(hostAllowed("127.0.0.1:4000", 4000))
        assertTrue(hostAllowed("LOCALHOST:4000", 4000))
        assertFalse(hostAllowed("127.0.0.1", 4000))
        assertFalse(hostAllowed("evil.example:4000", 4000))
        assertFalse(hostAllowed(null, 4000))
    }

    @Test
    fun `reads a body as a JSON object, an empty one as none`() {
        assertEquals(emptyMap<String, Any?>(), parseBody(" \n"))
        assertEquals(mapOf("id" to "x"), parseBody("""{"id":"x"}"""))
        assertEquals(400, problem { parseBody("{") }.status)
        assertEquals("The request is not valid JSON: unexpected end at position 1", problem { parseBody("[") }.message)
        assertEquals("The request must be a JSON object.", problem { parseBody("[1]") }.message)
        assertEquals("The request must be a JSON object.", problem { parseBody("null") }.message)
    }

    @Test
    fun `takes only absolute paths, and on Windows those that begin with a slash too, as Node does`() {
        val absolute = File(".").absoluteFile.path
        assertEquals(absolute, absoluteFile(absolute, windows = false))
        assertEquals("/srv/a.ts", absoluteFile("/srv/a.ts", windows = true))
        assertEquals("\\srv\\a.ts", absoluteFile("\\srv\\a.ts", windows = true))
        for (value in listOf("a.ts", "", 5.0, null)) {
            assertEquals("\"file\" must be an absolute path.", problem { absoluteFile(value, windows = true) }.message)
        }
        if (File.separatorChar == '\\') assertEquals(400, problem { absoluteFile("/srv/a.ts", windows = false) }.status)
    }

    @Test
    fun `makes up an id for a diff that has none, and takes only plain names`() {
        assertTrue(Regex("[0-9a-f-]{36}").matches(diffIdFrom(emptyMap())))
        assertEquals("first_1-A", diffIdFrom(mapOf("id" to "first_1-A")))
        for (value in listOf("../x", "", "a".repeat(65), 5.0, null)) assertEquals(400, problem { diffIdFrom(mapOf("id" to value)) }.status)
    }

    @Test
    fun `takes a line counted from 1, and none as none`() {
        assertNull(lineNumber(null))
        assertEquals(3, lineNumber(3.0))
        for (value in listOf(0.0, -1.0, 1.5, 3e9, "3", true)) {
            assertEquals("\"line\" must be a line number, counted from 1.", problem { lineNumber(value) }.message)
        }
    }

    @Test
    fun `reads the path and the query of an address as a URL does`() {
        val target = parseTarget("/selection/wait?since=3&timeout=25000&since=4&flag&&name=a%20b+c&broken=%zz#part")!!
        assertEquals("/selection/wait", target.path)
        assertEquals(mapOf("since" to "3", "timeout" to "25000", "flag" to "", "name" to "a b c", "broken" to "%zz"), target.query)
        assertEquals(emptyMap<String, String>(), parseTarget("/status")!!.query)
        assertNull(parseTarget("//"))
        assertNull(parseTarget("status"))
        assertNull(parseTarget("*"))
    }

    @Test
    fun `reads a number as JavaScript does`() {
        assertEquals(0.0, jsNumber(" "))
        assertEquals(25000.0, jsNumber(" 25000 "))
        assertEquals(-1.5, jsNumber("-1.5"))
        assertEquals(1000.0, jsNumber("1e3"))
        assertEquals(0.5, jsNumber(".5"))
        assertEquals(Double.POSITIVE_INFINITY, jsNumber("Infinity"))
        assertTrue(jsNumber("soon").isNaN())
        assertTrue(jsNumber("1f").isNaN())
    }

    @Test
    fun `says why something failed, or at least what failed`() {
        assertEquals("broken", reason(IllegalStateException("broken")))
        assertEquals("IllegalStateException", reason(IllegalStateException()))
    }
}
