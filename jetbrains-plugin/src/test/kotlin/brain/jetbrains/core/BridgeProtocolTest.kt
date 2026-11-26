package brain.jetbrains.core

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import java.io.IOException
import java.net.ConnectException
import java.net.Socket
import java.nio.file.Files
import java.nio.file.Path

/** The lock file, who the server answers, and how it answers what it cannot serve. */
class BridgeProtocolTest : BridgeFixture() {
    @Suppress("UNCHECKED_CAST")
    private fun lock(bridge: Bridge): Map<String, Any?> = Json.parse(Files.readString(bridge.lockFile!!.file)) as Map<String, Any?>

    @Test
    fun `writes the lock file on start with port, pid, token, IDE name and folders`() {
        val (_, bridge) = started()
        assertEquals(home.resolve("ide").resolve("${bridge.port}.json"), bridge.lockFile!!.file)
        assertEquals(
            mapOf("port" to bridge.port.toDouble(), "pid" to ProcessHandle.current().pid().toDouble(), "token" to bridge.token, "ideName" to "Fake Storm", "workspaceFolders" to listOf(work.toString())),
            lock(bridge),
        )
        assertTrue(Regex("[0-9a-f]{64}").matches(bridge.token))
        assertTrue(bridge.port > 0)
    }

    @Test
    fun `gets a new token and port for every window`() {
        val (_, first) = started()
        val (_, second) = started()
        assertNotEquals(first.token, second.token)
        assertNotEquals(first.port, second.port)
        assertEquals(setOf("${first.port}.json", "${second.port}.json"), home.resolve("ide").toFile().list()!!.toSet())
    }

    @Test
    fun `writes the lock file again when the folders change, and only while the server listens`() {
        val (fake, bridge) = created()
        bridge.writeLockFile()
        assertNull(bridge.lockFile)
        bridge.start()
        bridge.start()
        fake.folders = listOf(work.toString(), work.resolve("other").toString())
        bridge.writeLockFile()
        assertEquals(listOf(work.toString(), work.resolve("other").toString()), lock(bridge)["workspaceFolders"])
        val file = bridge.lockFile!!.file
        bridge.stop()
        bridge.writeLockFile()
        assertFalse(Files.exists(file))
    }

    @Test
    fun `goes into brain's folder in the home folder without BRAIN_CONFIG_DIR`() {
        val (_, bridge) = started(options = options(env = emptyMap()))
        assertEquals(home.resolve(".brain").resolve("ide").resolve("${bridge.port}.json"), bridge.lockFile!!.file)
    }

    @Test
    fun `says so when the lock file cannot be written, and has nothing to remove at the end`() {
        val blocker = home.resolve("not-a-folder")
        Files.writeString(blocker, "")
        val (fake, bridge) = started(options = options(env = mapOf("BRAIN_CONFIG_DIR" to blocker.toString())))
        assertNull(bridge.lockFile)
        assertEquals(listOf(true), fake.warnings)
        assertTrue(Regex("^brain will not find this window: .*not-a-folder.*ide.*\\.json could not be written \\(.+\\)\\.$").matches(fake.messages.single()), fake.messages.single())
        bridge.stop()
        assertEquals("", Files.readString(blocker))
    }

    @Test
    fun `removes the lock file and stops the server when it stops, and does not start again`() {
        val (_, bridge) = started()
        val file = bridge.lockFile!!.file
        bridge.stop()
        bridge.stop()
        assertFalse(Files.exists(file))
        assertNull(bridge.lockFile)
        assertThrows<ConnectException> { Socket("127.0.0.1", bridge.port).close() }
        bridge.start()
        assertThrows<IOException> { Raw.request(bridge.port, "/status", bridge.token) }
    }

    @Test
    fun `can be stopped before it was started, and then never starts`() {
        val (_, bridge) = created()
        bridge.stop()
        bridge.start()
        assertEquals(0, bridge.port)
        assertEquals(emptyMap<String, String>(), bridge.terminalEnvironment())
    }

    @Test
    fun `refuses a request without a token or with a wrong one (401)`() {
        val (_, bridge) = started()
        val none = Raw.request(bridge.port, "/status")
        val wrong = Raw.request(bridge.port, "/status", "a".repeat(64))
        val almost = Raw.request(bridge.port, "/status", bridge.token.dropLast(1))
        val right = Raw.request(bridge.port, "/status", bridge.token)
        assertEquals(listOf(401, 401, 401, 200), listOf(none.status, wrong.status, almost.status, right.status))
        assertEquals(mapOf("error" to "The token is missing or wrong."), none.json())
        assertEquals("Bearer", none.header("WWW-Authenticate"))
        assertFalse(none.body.contains(bridge.token))
        assertEquals(
            mapOf("protocol" to 1.0, "ideName" to "Fake Storm", "pid" to ProcessHandle.current().pid().toDouble(), "workspaceFolders" to listOf(work.toString())),
            right.json(),
        )
    }

    @Test
    fun `refuses a request that is addressed to another host name (403), before it looks at the token`() {
        val (_, bridge) = started()
        val ask = { host: String? -> Raw.request(bridge.port, "/status", bridge.token, host = host).status }
        assertEquals(listOf(403, 403, 403, 200, 200), listOf(ask("evil.example:${bridge.port}"), ask("127.0.0.1"), ask("127.0.0.1:${bridge.port + 1}"), ask("localhost:${bridge.port}"), ask("127.0.0.1:${bridge.port}")))
        assertEquals(403, Raw.request(bridge.port, "/status", host = "evil.example").status)
        // HTTP/1.1 requires a host (400); in HTTP/1.0 the request reaches the bridge, which refuses it.
        assertEquals(400, Raw.request(bridge.port, "/status", bridge.token, host = null).status)
        val old = Raw.request(bridge.port, "/status", bridge.token, host = null, version = "1.0")
        assertEquals("HTTP/1.1 403 Forbidden", old.head.lines().first())
        assertEquals(mapOf("error" to "Only requests addressed to 127.0.0.1 are answered."), old.json())
    }

    @Test
    fun `answers 404 for what it does not know, 400 for broken JSON and addresses, 413 for more than 5 MB`() {
        val (_, bridge) = started()
        val token = bridge.token
        assertEquals(mapOf("error" to "There is nothing at GET /nothing."), Raw.request(bridge.port, "/nothing", token).json())
        assertEquals(404, Raw.request(bridge.port, "/selection", token, method = "DELETE").status)
        val broken = Raw.request(bridge.port, "/open", token, "{\"file\":")
        assertEquals(400, broken.status)
        assertTrue((broken.json()["error"] as String).startsWith("The request is not valid JSON"))
        assertEquals(400, Raw.request(bridge.port, "/open", token, "[1]").status)
        val large = Raw.request(bridge.port, "/open", token, Json.write(mapOf("file" to "x".repeat(5 * 1024 * 1024))))
        assertEquals(listOf(413.0, mapOf("error" to "The request is larger than 5 MB.")), listOf(large.status.toDouble(), large.json()))
        assertEquals(mapOf("error" to "The address of the request cannot be read."), Raw.request(bridge.port, "//", token).json())
        // A request without a body counts as an empty one.
        assertEquals(mapOf("closed" to false), Raw.request(bridge.port, "/diff/close", token, method = "POST").json())
    }

    @Test
    fun `names itself by its kind when the IDE has no name, and tells folders as they change`() {
        val fake = FakeEditor(emptyList())
        fake.ideName = " "
        val (_, bridge) = started(fake)
        assertEquals(listOf("JetBrains IDE", emptyList<String>()), get(bridge, "/status").json().let { listOf(it["ideName"], it["workspaceFolders"]) })
        fake.folders = listOf(work.toString())
        assertEquals(listOf(work.toString()), get(bridge, "/status").json()["workspaceFolders"])
    }

    @Test
    fun `answers 500 with the reason when the IDE itself fails`() {
        val fake = FakeEditor(listOf(work.toString()))
        fake.viewFailure = IllegalStateException("The IDE is busy.")
        val (_, bridge) = started(fake)
        val answer = get(bridge, "/selection")
        assertEquals(500, answer.status)
        assertEquals(mapOf("error" to "The IDE is busy."), answer.json())
    }

    @Test
    fun `tells a terminal of the window its port`() {
        val (_, bridge) = started()
        assertEquals(mapOf("BRAIN_IDE_PORT" to bridge.port.toString()), bridge.terminalEnvironment())
    }

    @Test
    fun `takes the times of its own when none are given`() {
        val options = BridgeOptions()
        assertEquals(listOf(100L, 15_000L, System.getProperty("user.home"), ProcessHandle.current().pid()), listOf(options.selectionSettleMs, options.heartbeatMs, options.home, options.pid))
        assertEquals(System.getenv(), options.env)
        assertEquals(java.io.File.separatorChar == '\\', options.windows)
    }
}
