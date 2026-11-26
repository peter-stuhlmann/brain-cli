package brain.jetbrains.core

import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService

/**
 * A small HTTP/1.1 server that only this machine can reach (127.0.0.1), with one thread
 * per connection and one request per connection.
 *
 * After the request is read, its connection is watched: a client that goes away while its
 * answer is held is noticed at once, and its [Exchange] closes. What a request asks for is
 * up to `handle`, which may answer later from any thread.
 */
class HttpServer(
    private val threads: ExecutorService,
    private val maxBody: Int,
    private val handle: (Exchange) -> Unit,
) {
    private val listener = ServerSocket()
    private val connections = ConcurrentHashMap.newKeySet<Socket>()

    /** Starts listening on a free port and returns it. */
    fun start(): Int {
        listener.bind(InetSocketAddress(InetAddress.getByName("127.0.0.1"), 0))
        threads.execute(::accept)
        return listener.localPort
    }

    /** Stops listening and cuts every connection, answered or not. */
    fun stop() {
        listener.close()
        for (socket in connections) socket.close()
    }

    private fun accept() {
        while (true) {
            val socket = try {
                listener.accept()
            } catch (stopped: IOException) {
                return
            }
            connections.add(socket)
            threads.execute { serve(socket) }
        }
    }

    private fun serve(socket: Socket) {
        try {
            socket.soTimeout = READ_TIMEOUT_MS
            val input = BufferedInputStream(socket.getInputStream())
            val output = BufferedOutputStream(socket.getOutputStream())
            val request = try {
                HttpRequest.read(input, maxBody) { output.write(CONTINUE); output.flush() }
            } catch (malformed: HttpRequest.Malformed) {
                output.write(badRequest(malformed.reason))
                output.flush()
                // What the client still sends is read and dropped: closing with it unread would cut the answer off.
                socket.shutdownOutput()
                socket.soTimeout = LINGER_MS
                while (input.read() >= 0) continue
                return
            }
            val exchange = Exchange(request, output) { socket.close() }
            handle(exchange)
            // A client sends nothing more while it waits: the read ends when the connection does.
            socket.soTimeout = 0
            try {
                while (input.read() >= 0) continue
            } finally {
                exchange.close()
            }
        } catch (gone: IOException) {
            // The client went away; the exchange, if there was one, is closed.
        } finally {
            socket.close()
            connections.remove(socket)
        }
    }
}

/** A client that does not finish sending its request in this time is cut off. */
private const val READ_TIMEOUT_MS = 30_000

/** How long the rest of a request that is refused is waited for. */
private const val LINGER_MS = 1_000

private val CONTINUE = "HTTP/1.1 100 Continue\r\n\r\n".toByteArray(Charsets.ISO_8859_1)

/** The answer to a request that cannot be read as HTTP; the bridge never sees it. */
private fun badRequest(message: String): ByteArray {
    val body = Json.write(mapOf("error" to message)).toByteArray(Charsets.UTF_8)
    val head = "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n"
    return head.toByteArray(Charsets.ISO_8859_1) + body
}
