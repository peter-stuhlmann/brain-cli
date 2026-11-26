package brain.jetbrains.core

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows

class JsonTest {
    private fun invalid(text: String): String = assertThrows<Json.Invalid> { Json.parse(text) }.message!!

    @Test
    fun `reads what brain sends`() {
        val text = """ { "id" : "a1", "file": "C:\\work\\a.ts", "line": 3, "n": -1.5e2, "list": [true, false, null, [], {}], "empty": {} } """
        assertEquals(
            mapOf("id" to "a1", "file" to "C:\\work\\a.ts", "line" to 3.0, "n" to -150.0, "list" to listOf(true, false, null, emptyList<Any>(), emptyMap<String, Any>()), "empty" to emptyMap<String, Any>()),
            Json.parse(text),
        )
        assertEquals(0.25, Json.parse("0.25"))
        assertEquals("x", Json.parse("\"x\""))
    }

    @Test
    fun `reads every escape, and characters beyond the basic plane as their two halves`() {
        assertEquals("\" \\ / \b \u000c \n \r \t é \uD83D\uDE00", Json.parse("\"\\\" \\\\ \\/ \\b \\f \\n \\r \\t \\u00e9 \\ud83d\\uDE00\""))
    }

    @Test
    fun `says what is wrong and where`() {
        assertEquals("unexpected end at position 0", invalid(""))
        assertEquals("unexpected end at position 8", invalid("{\"file\":"))
        assertEquals("unexpected text after the value at position 3", invalid("{} x"))
        assertEquals("unexpected character 'x' at position 0", invalid("x"))
        assertEquals("unexpected character '+' at position 0", invalid("+1"))
        assertEquals("unexpected character 't' at position 0", invalid("tru"))
        assertEquals("broken number at position 0", invalid("-x"))
        assertEquals("expected a name in quotes at position 1", invalid("{1:2}"))
        assertEquals("expected a name in quotes at position 1", invalid("{"))
        assertEquals("expected ':' at position 5", invalid("{\"a\" 1}"))
        assertEquals("expected '}' at position 7", invalid("{\"a\":1 \"b\":2}"))
        assertEquals("expected ']' at position 3", invalid("[1 2]"))
        assertEquals("unterminated string at position 4", invalid("\"abc"))
        assertEquals("unterminated string at position 2", invalid("\"\\"))
        assertEquals("control character in a string at position 2", invalid("\"\u0001\""))
        assertEquals("broken \\u escape at position 3", invalid("\"\\u12\""))
        assertEquals("broken \\u escape at position 3", invalid("\"\\u+123\""))
        assertEquals("unknown escape '\\x' at position 3", invalid("\"\\x\""))
    }

    @Test
    fun `refuses what is nested deeper than any request`() {
        assertEquals(1, (Json.parse("[".repeat(512) + "]".repeat(512)) as List<*>).size)
        assertEquals("nested too deeply at position 512", invalid("[".repeat(513) + "]".repeat(513)))
    }

    @Test
    fun `writes answers, with what must be escaped escaped`() {
        val value = linkedMapOf("text" to "a\"b\\c\nd\re\tf\u0001g", "n" to 3, "big" to 4_000_000_000L, "ok" to true, "none" to null, "list" to listOf(1, "x"), "set" to setOf<Int>())
        assertEquals("""{"text":"a\"b\\c\nd\re\tf\u0001g","n":3,"big":4000000000,"ok":true,"none":null,"list":[1,"x"],"set":[]}""", Json.write(value))
        assertEquals(mapOf("text" to value["text"], "n" to 3.0, "big" to 4e9, "ok" to true, "none" to null, "list" to listOf(1.0, "x"), "set" to emptyList<Any>()), Json.parse(Json.write(value)))
    }

    @Test
    fun `refuses to write what JSON has no form for`() {
        assertEquals("java.lang.Object cannot be written as JSON.", assertThrows<IllegalArgumentException> { Json.write(Any()) }.message)
    }
}
