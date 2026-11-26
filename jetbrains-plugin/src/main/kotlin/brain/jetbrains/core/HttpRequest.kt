package brain.jetbrains.core

import java.io.ByteArrayOutputStream
import java.io.InputStream

/**
 * A request as it came in, read by hand: the JDK's own server cannot tell when a client
 * goes away, and a diff that waits for the user must be taken back then.
 *
 * Header names are in lower case. A body larger than [maxBody] is read to its end but not
 * kept, so that the client still gets the answer that it was too large.
 */
class HttpRequest(
    val method: String,
    val target: String,
    val headers: Map<String, String>,
    val body: ByteArray,
    val bodyTooLarge: Boolean,
) {
    /** A request that cannot be read as HTTP at all. */
    class Malformed(val reason: String) : Exception(reason)

    companion object {
        private const val MAX_HEAD_BYTES = 64 * 1024
        private const val MAX_CHUNK_LINE = 1024
        private val REQUEST_LINE = Regex("^([A-Z]+) (\\S+) HTTP/(1\\.[01])$")

        /**
         * Reads one request. `continued` is called before the body is read when the client
         * waits for leave to send it (`Expect: 100-continue`).
         */
        fun read(input: InputStream, maxBody: Int, continued: () -> Unit): HttpRequest {
            val head = Head(input, MAX_HEAD_BYTES)
            val line = REQUEST_LINE.find(head.line()) ?: throw Malformed("The request line cannot be read.")
            val (method, target, version) = line.destructured
            val headers = LinkedHashMap<String, String>()
            while (true) {
                val header = head.line()
                if (header.isEmpty()) break
                val colon = header.indexOf(':')
                if (colon < 1) throw Malformed("A header cannot be read.")
                val name = header.substring(0, colon).trim().lowercase()
                val value = header.substring(colon + 1).trim()
                val known = headers[name]
                headers[name] = if (known == null) value else "$known, $value"
            }
            // HTTP/1.1 requires the name the request is addressed to; the server checks it.
            if (version == "1.1" && headers["host"] == null) throw Malformed("The request names no host.")
            if (headers["expect"].equals("100-continue", ignoreCase = true)) continued()
            val body = Body(input, maxBody)
            if ("chunked" in headers["transfer-encoding"].orEmpty().lowercase()) body.readChunked() else body.readLength(headers["content-length"])
            return HttpRequest(method, target, headers, body.bytes(), body.tooLarge)
        }
    }

    /**
     * Lines of text, read byte by byte so that nothing of the body is taken along. All
     * lines read through one `Head` together may not be longer than `limit`.
     */
    private class Head(private val input: InputStream, private val limit: Int) {
        private var read = 0

        fun line(): String {
            val bytes = ByteArrayOutputStream()
            while (true) {
                val byte = input.read()
                if (byte < 0) throw Malformed("The request ended early.")
                if (++read > limit) throw Malformed("A line of the request is too long.")
                if (byte == '\n'.code) break
                bytes.write(byte)
            }
            return bytes.toString(Charsets.ISO_8859_1).removeSuffix("\r")
        }
    }

    private class Body(private val input: InputStream, private val max: Int) {
        private val kept = ByteArrayOutputStream()
        private var size = 0L
        val tooLarge get() = size > max

        fun bytes(): ByteArray = if (tooLarge) ByteArray(0) else kept.toByteArray()

        fun readLength(header: String?) {
            val length = (header ?: "0").toLongOrNull()
            if (length == null || length < 0) throw Malformed("The length of the body cannot be read.")
            take(length)
        }

        fun readChunked() {
            while (true) {
                // Each chunk has a line of its own: a body of many chunks is not a head that is too large.
                val length = Head(input, MAX_CHUNK_LINE).line().substringBefore(';').trim().toLongOrNull(16)
                if (length == null || length < 0) throw Malformed("A chunk of the body cannot be read.")
                if (length == 0L) break
                take(length)
                Head(input, MAX_CHUNK_LINE).line()
            }
            // The trailer, which ends with an empty line.
            val trailer = Head(input, MAX_HEAD_BYTES)
            while (trailer.line().isNotEmpty()) continue
        }

        private fun take(length: Long) {
            val buffer = ByteArray(8192)
            var left = length
            while (left > 0) {
                val count = input.read(buffer, 0, minOf(left, buffer.size.toLong()).toInt())
                if (count < 0) throw Malformed("The body ended early.")
                if (size + count <= max) kept.write(buffer, 0, count)
                size += count
                left -= count
            }
        }
    }
}
