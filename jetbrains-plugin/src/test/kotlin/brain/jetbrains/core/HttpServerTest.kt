package brain.jetbrains.core

import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.io.ByteArrayInputStream
import java.io.IOException
import java.io.OutputStream
import java.net.Socket
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/** The server at the level of HTTP, with a handler that tells what it got. */
class HttpServerTest {
    private val threads = Executors.newCachedThreadPool()
    private val exchanges = LinkedBlockingQueue<Exchange>()
    private val server = HttpServer(threads, 16) { exchange ->
        exchanges.add(exchange)
        val request = exchange.request
        if (request.target != "/hold") {
            val body = mapOf("method" to request.method, "target" to request.target, "body" to request.body.toString(Charsets.UTF_8), "tooLarge" to request.bodyTooLarge, "host" to request.headers["host"])
            exchange.respond(200, JSON_HEADERS, Json.write(body))
        }
    }
    private val port = server.start()

    @AfterEach
    fun stop() {
        server.stop()
        threads.shutdownNow()
    }

    private fun send(text: String) = Raw.send(port, text.toByteArray(Charsets.ISO_8859_1))

    @Test
    fun `answers with JSON, its length, and the end of the connection`() {
        val answer = Raw.request(port, "/status?x=1")
        assertEquals(200, answer.status)
        assertEquals("HTTP/1.1 200 OK", answer.head.lines().first())
        assertEquals("application/json; charset=utf-8", answer.header("Content-Type"))
        assertEquals("no-store", answer.header("Cache-Control"))
        assertEquals("close", answer.header("Connection"))
        assertEquals(answer.body.toByteArray().size.toString(), answer.header("Content-Length"))
        assertEquals(mapOf("method" to "GET", "target" to "/status?x=1", "body" to "", "tooLarge" to false, "host" to "127.0.0.1:$port"), answer.json())
    }

    @Test
    fun `reads a body by its length or in chunks, and lets a client send it that waits for leave`() {
        assertEquals("{\"a\":1}", send("POST /x HTTP/1.1\r\nHost: h\r\nContent-Length: 7\r\n\r\n{\"a\":1}").json()["body"])
        val chunked = send("POST /x HTTP/1.1\r\nHost: h\r\nTransfer-Encoding: Chunked\r\n\r\n3;note\r\nabc\r\n2\r\nde\r\n0\r\nTrailer: x\r\n\r\n")
        assertEquals("abcde", chunked.json()["body"])
        // A body sent in other ways, as with gzip, is not one the server knows: it reads none.
        assertEquals("", send("POST /x HTTP/1.1\r\nHost: h\r\nTransfer-Encoding: gzip\r\n\r\n").json()["body"])
        val continued = send("POST /x HTTP/1.1\r\nHost: h\r\nExpect: 100-continue\r\nContent-Length: 2\r\n\r\nok")
        assertEquals(100, continued.status)
        assertTrue(continued.body.startsWith("HTTP/1.1 200 OK\r\n") && continued.body.contains("\"body\":\"ok\""), continued.body)
        // Headers that come twice are joined; lines may end without the carriage return.
        assertEquals("a, b", send("GET /x HTTP/1.1\nHost: a\nHost: b\n\n").json()["host"])
    }

    @Test
    fun `reads a body that is too large to its end, but keeps none of it`() {
        val large = send("POST /x HTTP/1.1\r\nHost: h\r\nContent-Length: 20\r\n\r\n" + "x".repeat(20)).json()
        assertEquals(listOf("", true), listOf(large["body"], large["tooLarge"]))
        val chunked = send("POST /x HTTP/1.1\r\nHost: h\r\nTransfer-Encoding: chunked\r\n\r\n10\r\n${"y".repeat(16)}\r\n1\r\nz\r\n0\r\n\r\n").json()
        assertEquals(listOf("", true), listOf(chunked["body"], chunked["tooLarge"]))
        assertEquals("y".repeat(16), send("POST /x HTTP/1.1\r\nHost: h\r\nContent-Length: 16\r\n\r\n" + "y".repeat(16)).json()["body"])
    }

    @Test
    fun `refuses what cannot be read as HTTP, and passes a request without a host in HTTP 1_0 on`() {
        val broken = mapOf(
            "GARBAGE\r\n\r\n" to "The request line cannot be read.",
            "GET /x HTTP/2.0\r\n\r\n" to "The request line cannot be read.",
            "GET /x HTTP/1.1\r\nno colon\r\n\r\n" to "A header cannot be read.",
            "GET /x HTTP/1.1\r\n: empty name\r\n\r\n" to "A header cannot be read.",
            "GET /x HTTP/1.1\r\n\r\n" to "The request names no host.",
            "POST /x HTTP/1.1\r\nHost: h\r\nContent-Length: x\r\n\r\n" to "The length of the body cannot be read.",
            "POST /x HTTP/1.1\r\nHost: h\r\nContent-Length: -1\r\n\r\n" to "The length of the body cannot be read.",
            "POST /x HTTP/1.1\r\nHost: h\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n" to "A chunk of the body cannot be read.",
            "POST /x HTTP/1.1\r\nHost: h\r\nTransfer-Encoding: chunked\r\n\r\n-1\r\n" to "A chunk of the body cannot be read.",
            "GET /x HTTP/1.1\r\nHost: ${"h".repeat(70_000)}\r\n\r\n" to "A line of the request is too long.",
        )
        for ((request, message) in broken) {
            val answer = send(request)
            assertEquals(400, answer.status, request.take(40))
            assertEquals(mapOf("error" to message), answer.json())
            assertEquals("close", answer.header("Connection"))
        }
        assertEquals(mapOf("method" to "GET", "target" to "/x", "body" to "", "tooLarge" to false, "host" to null), send("GET /x HTTP/1.0\r\n\r\n").json())
    }

    @Test
    fun `cuts off a client that ends its request early`() {
        val cut = listOf("GET /x HTTP/1.1\r\nHost: h\r\n", "POST /x HTTP/1.1\r\nHost: h\r\nContent-Length: 10\r\n\r\nabc")
        for (request in cut) {
            Socket("127.0.0.1", port).use { socket ->
                socket.getOutputStream().write(request.toByteArray())
                socket.shutdownOutput()
                val text = socket.getInputStream().readBytes().toString(Charsets.UTF_8)
                assertTrue(text.startsWith("HTTP/1.1 400 Bad Request"), text)
            }
        }
        assertEquals(0, exchanges.size)
    }

    @Test
    fun `notices at once when a client goes away while its answer is held`() {
        val closed = AtomicInteger()
        val socket = Socket("127.0.0.1", port)
        socket.getOutputStream().write("GET /hold HTTP/1.1\r\nHost: h\r\n\r\n".toByteArray())
        val exchange = exchanges.poll(5, TimeUnit.SECONDS)!!
        exchange.onClose { closed.incrementAndGet() }
        // Whatever the client sends after its request is no reason to answer it.
        socket.getOutputStream().write("more".toByteArray())
        Thread.sleep(50)
        assertTrue(exchange.isOpen)
        socket.close()
        until("the server to notice") { closed.get() == 1 }
        assertFalse(exchange.isOpen)
        // Told once, and at once when it is gone already; an answer now goes nowhere.
        exchange.onClose { closed.incrementAndGet() }
        exchange.respond(200, JSON_HEADERS, "{}")
        exchange.begin(200, JSON_HEADERS)
        exchange.end("{}")
        assertEquals(2, closed.get())
    }

    @Test
    fun `cuts every connection when it stops, answered or not`() {
        val socket = Socket("127.0.0.1", port)
        socket.getOutputStream().write("GET /hold HTTP/1.1\r\nHost: h\r\n\r\n".toByteArray())
        val exchange = exchanges.poll(5, TimeUnit.SECONDS)!!
        server.stop()
        until("the connection to be cut") { !exchange.isOpen }
        assertEquals(-1, socket.getInputStream().read())
        socket.close()
    }

    @Test
    fun `sends an answer in parts, and only once`() {
        val parts = CopyOnWriteArrayList<String>()
        val answer = Raw.later(port, "/hold", received = { parts.add(it) })
        val exchange = exchanges.poll(5, TimeUnit.SECONDS)!!
        // Parts before the head, and a whole answer after it, are not sent.
        exchange.write("lost")
        exchange.begin(200, JSON_HEADERS)
        exchange.respond(500, JSON_HEADERS, "{}")
        exchange.begin(500, JSON_HEADERS)
        exchange.write("  ")
        until("the first part") { parts.any { it == "  " } }
        exchange.end("{\"done\":true}")
        val done = answer.get(5, TimeUnit.SECONDS)
        assertEquals(200, done.status)
        assertEquals(null, done.header("Content-Length"))
        assertEquals("  {\"done\":true}", done.body)
    }

    @Test
    fun `closes an answer whose client cannot be written to any more`() {
        val failing = object : OutputStream() {
            override fun write(b: Int) = throw IOException("gone")
        }
        val disconnected = AtomicInteger()
        fun exchange() = Exchange(HttpRequest("GET", "/", emptyMap(), ByteArray(0), false), failing) { disconnected.incrementAndGet() }
        val begun = exchange()
        begun.begin(200, JSON_HEADERS)
        assertFalse(begun.isOpen)
        val writing = Exchange(HttpRequest("GET", "/", emptyMap(), ByteArray(0), false), object : OutputStream() {
            var calls = 0
            override fun write(b: Int) {
                if (++calls > 200) throw IOException("gone")
            }
        }) { disconnected.incrementAndGet() }
        writing.begin(200, JSON_HEADERS)
        assertTrue(writing.isOpen)
        writing.write("x".repeat(300))
        assertFalse(writing.isOpen)
        exchange().respond(200, JSON_HEADERS, "{}")
        assertEquals(3, disconnected.get())
    }

    @Test
    fun `names the status of every answer`() {
        assertEquals("Payload Too Large", Exchange.reasonPhrase(413))
        assertEquals("Status 299", Exchange.reasonPhrase(299))
    }

    @Test
    fun `reads a request from any stream`() {
        val request = HttpRequest.read(ByteArrayInputStream("GET / HTTP/1.1\r\nHost: h\r\n\r\n".toByteArray()), 16) { throw AssertionError("no leave needed") }
        assertEquals(listOf("GET", "/"), listOf(request.method, request.target))
    }
}
