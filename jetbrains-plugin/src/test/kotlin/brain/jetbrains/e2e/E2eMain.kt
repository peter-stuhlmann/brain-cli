package brain.jetbrains.e2e

import brain.jetbrains.core.Bridge
import brain.jetbrains.core.DiffView
import brain.jetbrains.core.EditorApi
import brain.jetbrains.core.FakeEditor
import brain.jetbrains.core.Json
import brain.jetbrains.core.Outcome
import brain.jetbrains.core.Problem
import brain.jetbrains.core.Severity
import brain.jetbrains.core.Span
import java.io.FileDescriptor
import java.io.FileOutputStream
import java.io.PrintStream
import kotlin.system.exitProcess

/**
 * The bridge of the plugin on a stand-in for the IDE, as a program of its own: brain's
 * own tests (`test/int-ide-jetbrains.test.ts`) start it and talk to it with brain's real
 * client, as brain talks to PhpStorm.
 *
 * It takes the project folder as its argument and finds brain's folder as the plugin does
 * (`BRAIN_CONFIG_DIR`). The test plays the user through standard input, one JSON object
 * per line, and hears through standard output what the IDE was asked to do:
 *
 * - `{"do":"front","file":…,"selection":[0,0,1,0],"text":…,"open":[…]}` puts a file in front
 * - `{"do":"problems","items":[{"file":…,"line":0,"column":0,"severity":"error","message":…}]}`
 * - `{"do":"decide","outcome":"accepted"}` presses a button of the diff shown last
 * - `{"do":"stop"}` closes the window
 *
 * Every command is answered with `{"event":"done"}`; the IDE being asked something prints
 * `{"event":"diff",…}`, `{"event":"diffClosed",…}` or `{"event":"opened",…}`.
 */
fun main(args: Array<String>) {
    val fake = FakeEditor(args.toList())
    val bridge = Bridge(Printing(fake))
    bridge.start()
    emit("event" to "ready", "port" to bridge.port, "lock" to bridge.lockFile?.file?.toString())
    for (line in System.`in`.bufferedReader(Charsets.UTF_8).lineSequence()) {
        // A shell may put a byte order mark before the first line.
        val text = line.removePrefix("﻿").trim()
        if (text.isEmpty()) continue
        @Suppress("UNCHECKED_CAST")
        val command = Json.parse(text) as Map<String, Any?>
        when (command["do"]) {
            "front" -> {
                val (startLine, startColumn, endLine, endColumn) = (command["selection"] as List<*>).map { (it as Double).toInt() }
                val file = command["file"] as String
                @Suppress("UNCHECKED_CAST")
                fake.front(file, Span(startLine, startColumn, endLine, endColumn), command["text"] as String, command["open"] as List<String>)
                bridge.selection.mayHaveChanged()
            }
            "problems" -> fake.problems = (command["items"] as List<*>).map { problemOf(it as Map<*, *>) }
            "decide" -> fake.shown.last().decide(Outcome.valueOf((command["outcome"] as String).uppercase()))
            "stop" -> {
                val lock = bridge.lockFile?.file?.toFile()
                bridge.stop()
                emit("event" to "done", "do" to "stop", "lockRemoved" to (lock != null && !lock.exists()))
                exitProcess(0)
            }
        }
        emit("event" to "done", "do" to command["do"])
    }
    bridge.stop()
}

private fun problemOf(item: Map<*, *>) = Problem(
    file = item["file"] as String,
    line = (item["line"] as Double).toInt(),
    column = (item["column"] as Double).toInt(),
    severity = Severity.valueOf((item["severity"] as String).uppercase()),
    message = item["message"] as String,
    source = item["source"] as String?,
    code = item["code"] as String?,
)

/** Standard output in UTF-8, whatever the system's own code page is: file contents travel through it. */
private val out = PrintStream(FileOutputStream(FileDescriptor.out), true, Charsets.UTF_8)

private fun emit(vararg fields: Pair<String, Any?>) {
    synchronized(out) {
        out.println(Json.write(linkedMapOf(*fields)))
    }
}

/** The stand-in, telling the test what the bridge asks of it. */
private class Printing(private val fake: FakeEditor) : EditorApi by fake {
    override fun showDiff(diff: DiffView, decided: (Outcome) -> Unit) {
        fake.showDiff(diff, decided)
        emit("event" to "diff", "id" to diff.id, "file" to diff.file, "proposed" to diff.proposed, "title" to diff.title, "isNew" to diff.isNew)
    }

    override fun closeDiff(id: String) {
        fake.closeDiff(id)
        emit("event" to "diffClosed", "id" to id)
    }

    override fun open(file: String, line: Int?) {
        fake.open(file, line)
        emit("event" to "opened", "file" to file, "line" to line)
    }
}
