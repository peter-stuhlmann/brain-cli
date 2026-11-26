package brain.jetbrains.core

import java.io.ByteArrayOutputStream
import java.net.Socket
import java.util.concurrent.CompletableFuture

/** An answer as it came over the wire. */
class Answer(val status: Int, val head: String, val body: String) {
    fun header(name: String): String? =
        head.lines().drop(1).firstOrNull { it.substringBefore(':').equals(name, ignoreCase = true) }?.substringAfter(':')?.trim()

    /** The body read as JSON. */
    @Suppress("UNCHECKED_CAST")
    fun json(): Map<String, Any?> = Json.parse(body) as Map<String, Any?>
}

/**
 * Requests the way any program on this machine could send them, with full control over
 * every byte, as the tests of the VS Code extension do with `raw()`.
 */
object Raw {
    /** Sends `bytes` and reads the answer to the end of the connection. `received` sees the body as it grows. */
    fun send(port: Int, bytes: ByteArray, received: ((String) -> Unit)? = null): Answer =
        Socket("127.0.0.1", port).use { socket ->
            socket.soTimeout = 20_000
            socket.getOutputStream().apply { write(bytes); flush() }
            val all = ByteArrayOutputStream()
            val buffer = ByteArray(8192)
            val input = socket.getInputStream()
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                all.write(buffer, 0, count)
                received?.invoke(bodyOf(all.toString(Charsets.UTF_8)))
            }
            val text = all.toString(Charsets.UTF_8)
            val head = text.substringBefore("\r\n\r\n")
            Answer(head.substringAfter(' ').substringBefore(' ').toInt(), head, bodyOf(text))
        }

    private fun bodyOf(text: String) = text.substringAfter("\r\n\r\n", "")

    fun request(
        port: Int,
        path: String,
        token: String? = null,
        body: String? = null,
        method: String = if (body == null) "GET" else "POST",
        host: String? = "127.0.0.1:$port",
        version: String = "1.1",
        received: ((String) -> Unit)? = null,
    ): Answer {
        val bytes = body?.toByteArray(Charsets.UTF_8)
        val head = StringBuilder("$method $path HTTP/$version\r\n")
        if (host != null) head.append("Host: $host\r\n")
        if (token != null) head.append("Authorization: Bearer $token\r\n")
        if (bytes != null) head.append("Content-Type: application/json\r\nContent-Length: ${bytes.size}\r\n")
        head.append("\r\n")
        return send(port, head.toString().toByteArray(Charsets.ISO_8859_1) + (bytes ?: ByteArray(0)), received)
    }

    /** The same, without waiting for the answer. */
    fun later(port: Int, path: String, token: String? = null, body: String? = null, received: ((String) -> Unit)? = null): CompletableFuture<Answer> =
        CompletableFuture.supplyAsync { request(port, path, token, body, received = received) }
}

/** Waits until `condition` holds, for at most `ms`. */
fun until(what: String, ms: Long = 5_000, condition: () -> Boolean) {
    val end = System.currentTimeMillis() + ms
    while (!condition()) {
        if (System.currentTimeMillis() > end) throw AssertionError("Timed out waiting for $what.")
        Thread.sleep(5)
    }
}
