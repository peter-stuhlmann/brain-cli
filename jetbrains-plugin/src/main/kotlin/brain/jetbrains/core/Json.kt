package brain.jetbrains.core

/**
 * JSON as brain sends and reads it, without a library: the plugin ships nothing that the
 * IDE could bring in another version, and the tests run without the IDE.
 *
 * Objects are read as `Map<String, Any?>`, arrays as `List<Any?>`, numbers as `Double`,
 * as in JavaScript, which is where brain's requests come from.
 */
object Json {
    /** Deeper than any request of brain, and shallow enough that reading never runs out of stack. */
    private const val MAX_DEPTH = 512

    class Invalid(message: String) : Exception(message)

    fun parse(text: String): Any? = Reader(text).document()

    fun write(value: Any?): String = StringBuilder().also { append(it, value) }.toString()

    private fun append(out: StringBuilder, value: Any?) {
        when (value) {
            null -> out.append("null")
            is String -> quote(out, value)
            is Boolean, is Number -> out.append(value.toString())
            is Map<*, *> -> {
                out.append('{')
                value.entries.forEachIndexed { index, (key, item) ->
                    if (index > 0) out.append(',')
                    quote(out, key.toString())
                    out.append(':')
                    append(out, item)
                }
                out.append('}')
            }
            is Iterable<*> -> {
                out.append('[')
                value.forEachIndexed { index, item ->
                    if (index > 0) out.append(',')
                    append(out, item)
                }
                out.append(']')
            }
            else -> throw IllegalArgumentException("${value.javaClass.name} cannot be written as JSON.")
        }
    }

    private fun quote(out: StringBuilder, text: String) {
        out.append('"')
        for (char in text) {
            when (char) {
                '"' -> out.append("\\\"")
                '\\' -> out.append("\\\\")
                '\n' -> out.append("\\n")
                '\r' -> out.append("\\r")
                '\t' -> out.append("\\t")
                else -> if (char < ' ') out.append("\\u%04x".format(char.code)) else out.append(char)
            }
        }
        out.append('"')
    }

    private class Reader(private val text: String) {
        private var at = 0
        private var depth = 0

        fun document(): Any? {
            val value = value()
            skipBlanks()
            if (at < text.length) fail("unexpected text after the value")
            return value
        }

        private fun fail(what: String): Nothing = throw Invalid("$what at position $at")

        private fun skipBlanks() {
            while (at < text.length && text[at] in " \t\r\n") at++
        }

        private fun value(): Any? {
            skipBlanks()
            if (at >= text.length) fail("unexpected end")
            return when (val char = text[at]) {
                '{' -> nested { objectValue() }
                '[' -> nested { arrayValue() }
                '"' -> string()
                't' -> word("true", true)
                'f' -> word("false", false)
                'n' -> word("null", null)
                else -> if (char == '-' || char in '0'..'9') number() else fail("unexpected character '$char'")
            }
        }

        private fun <T> nested(read: () -> T): T {
            if (++depth > MAX_DEPTH) fail("nested too deeply")
            return read().also { depth-- }
        }

        /** Takes `char` when it is next, after blanks. */
        private fun take(char: Char): Boolean {
            skipBlanks()
            if (at < text.length && text[at] == char) {
                at++
                return true
            }
            return false
        }

        private fun expect(char: Char) {
            if (!take(char)) fail("expected '$char'")
        }

        private fun objectValue(): Map<String, Any?> {
            at++
            val found = LinkedHashMap<String, Any?>()
            if (take('}')) return found
            do {
                skipBlanks()
                if (at >= text.length || text[at] != '"') fail("expected a name in quotes")
                val name = string()
                expect(':')
                found[name] = value()
            } while (take(','))
            expect('}')
            return found
        }

        private fun arrayValue(): List<Any?> {
            at++
            val found = ArrayList<Any?>()
            if (take(']')) return found
            do found.add(value()) while (take(','))
            expect(']')
            return found
        }

        private fun word(word: String, value: Any?): Any? {
            if (!text.startsWith(word, at)) fail("unexpected character '${text[at]}'")
            at += word.length
            return value
        }

        private fun number(): Double {
            val match = NUMBER.matchAt(text, at) ?: fail("broken number")
            at += match.value.length
            return match.value.toDouble()
        }

        private fun string(): String {
            at++
            val out = StringBuilder()
            while (true) {
                if (at >= text.length) fail("unterminated string")
                val char = text[at++]
                when {
                    char == '"' -> return out.toString()
                    char == '\\' -> out.append(escaped())
                    char < ' ' -> fail("control character in a string")
                    else -> out.append(char)
                }
            }
        }

        private fun escaped(): Char {
            if (at >= text.length) fail("unterminated string")
            return when (val char = text[at++]) {
                '"', '\\', '/' -> char
                'b' -> '\b'
                'f' -> '\u000c'
                'n' -> '\n'
                'r' -> '\r'
                't' -> '\t'
                'u' -> {
                    val digits = text.substring(at, minOf(at + 4, text.length))
                    if (!HEX.matches(digits)) fail("broken \\u escape")
                    at += 4
                    digits.toInt(16).toChar()
                }
                else -> fail("unknown escape '\\$char'")
            }
        }
    }

    private val NUMBER = Regex("-?(0|[1-9][0-9]*)(\\.[0-9]+)?([eE][+-]?[0-9]+)?")
    private val HEX = Regex("[0-9a-fA-F]{4}")
}
