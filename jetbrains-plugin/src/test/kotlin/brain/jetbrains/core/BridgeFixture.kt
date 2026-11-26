package brain.jetbrains.core

import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.io.TempDir
import java.io.File
import java.nio.file.Path

/**
 * The folders and the bridges of one test: a folder in place of brain's own (`~/.brain`,
 * given as `BRAIN_CONFIG_DIR`) and a project folder, both thrown away after the test.
 */
abstract class BridgeFixture {
    @TempDir
    lateinit var home: Path

    @TempDir
    lateinit var work: Path

    private val bridges = mutableListOf<Bridge>()

    @AfterEach
    fun stopBridges() {
        for (bridge in bridges) bridge.stop()
    }

    /** Fast timers, so that the tests need not wait for the real ones. */
    fun options(env: Map<String, String> = mapOf("BRAIN_CONFIG_DIR" to home.toString())) =
        BridgeOptions(selectionSettleMs = 10, heartbeatMs = 20, env = env, home = home.toString())

    /** A bridge for a window with these folders, not yet started; it is stopped after the test. */
    fun created(editor: FakeEditor = FakeEditor(listOf(work.toString())), options: BridgeOptions = options()): Pair<FakeEditor, Bridge> =
        editor to Bridge(editor, options).also { bridges.add(it) }

    /** A started bridge. */
    fun started(editor: FakeEditor = FakeEditor(listOf(work.toString())), options: BridgeOptions = options()): Pair<FakeEditor, Bridge> =
        created(editor, options).also { it.second.start() }

    /** Writes a file into the project folder and returns its full path. */
    fun write(name: String, text: String): String {
        val file = work.resolve(name).toFile()
        file.parentFile.mkdirs()
        file.writeText(text)
        return file.path
    }

    fun get(bridge: Bridge, path: String) = Raw.request(bridge.port, path, bridge.token)

    fun post(bridge: Bridge, path: String, body: Map<String, Any?>) = Raw.request(bridge.port, path, bridge.token, Json.write(body))

    fun file(name: String): String = File(work.toFile(), name).path
}
