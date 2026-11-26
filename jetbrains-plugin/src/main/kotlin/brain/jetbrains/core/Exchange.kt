package brain.jetbrains.core

import java.io.IOException
import java.io.OutputStream

/**
 * One request and its answer. The answer may be given later and from any thread: a
 * question about the selection is held until it changes, a diff until the user decided.
 *
 * Every answer ends the connection (`Connection: close`), so its end needs no length.
 * [onClose] hears when the connection is gone, whoever ended it: after the answer, or
 * when the client went away before.
 */
class Exchange internal constructor(
    val request: HttpRequest,
    private val output: OutputStream,
    private val disconnect: () -> Unit,
) {
    private val lock = Any()
    private var headWritten = false
    private var closed = false
    private val listeners = mutableListOf<() -> Unit>()

    /** False once the answer is complete or the client has gone. */
    val isOpen: Boolean get() = synchronized(lock) { !closed }

    /** Calls `listener` when the connection is gone; at once when it is gone already. */
    fun onClose(listener: () -> Unit) {
        val now = synchronized(lock) {
            if (!closed) listeners.add(listener)
            closed
        }
        if (now) listener()
    }

    /** The whole answer at once. Nothing happens when an answer was begun already or the client has gone. */
    fun respond(status: Int, headers: Map<String, String>, body: String) {
        val bytes = body.toByteArray(Charsets.UTF_8)
        synchronized(lock) {
            if (closed || headWritten) return
            send(head(status, headers + ("Content-Length" to bytes.size.toString())) + bytes)
        }
        close()
    }

    /** Begins an answer whose body follows in parts; [end] completes it. */
    fun begin(status: Int, headers: Map<String, String>) {
        val sent = synchronized(lock) {
            if (closed || headWritten) return
            send(head(status, headers))
        }
        if (!sent) close()
    }

    /** A part of an answer that was begun. */
    fun write(text: String) {
        val sent = synchronized(lock) {
            if (closed || !headWritten) return
            send(text.toByteArray(Charsets.UTF_8))
        }
        if (!sent) close()
    }

    /** The last part of an answer that was begun; the connection is closed after it. */
    fun end(text: String) {
        write(text)
        close()
    }

    /** Ends the connection, and tells those listening. Once is enough: later calls do nothing. */
    internal fun close() {
        val waiting = synchronized(lock) {
            if (closed) return
            closed = true
            listeners.toList().also { listeners.clear() }
        }
        disconnect()
        for (listener in waiting) listener()
    }

    /** Called with the lock held; false when the client has gone, and the connection is to be closed. */
    private fun send(bytes: ByteArray): Boolean =
        try {
            output.write(bytes)
            output.flush()
            true
        } catch (gone: IOException) {
            false
        }

    private fun head(status: Int, headers: Map<String, String>): ByteArray {
        headWritten = true
        val lines = StringBuilder("HTTP/1.1 $status ${reasonPhrase(status)}\r\n")
        for ((name, value) in headers + ("Connection" to "close")) lines.append("$name: $value\r\n")
        return lines.append("\r\n").toString().toByteArray(Charsets.ISO_8859_1)
    }

    companion object {
        private val PHRASES = mapOf(
            200 to "OK",
            400 to "Bad Request",
            401 to "Unauthorized",
            403 to "Forbidden",
            404 to "Not Found",
            409 to "Conflict",
            413 to "Payload Too Large",
            500 to "Internal Server Error",
        )

        fun reasonPhrase(status: Int): String = PHRASES[status] ?: "Status $status"
    }
}
