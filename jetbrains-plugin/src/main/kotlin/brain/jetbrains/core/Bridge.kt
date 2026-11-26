package brain.jetbrains.core

import java.io.File
import java.security.SecureRandom
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ThreadFactory
import java.util.concurrent.TimeUnit

/**
 * brain for JetBrains IDEs: lets the terminal agent `brain` see what the user sees in the IDE.
 *
 * Every project window starts a small web server that only this machine can reach, and
 * writes down where it is, and the secret needed to talk to it, in the lock file
 * `<brain's folder>/ide/<port>.json`. brain reads that file and can then ask for the file
 * and selection in front, for the problems the IDE found, to open a file, and to show a
 * proposed change as a diff that the user accepts or rejects.
 *
 * It speaks exactly the protocol of the VS Code extension (`vscode-extension/src/bridge.ts`),
 * so brain does not need to know which of the two it talks to. The bridge never changes a
 * file itself: it only reports what the user decided.
 */
class Bridge(private val editor: EditorApi, options: BridgeOptions = BridgeOptions()) {
    private val heartbeatMs = options.heartbeatMs
    private val env = options.env
    private val home = options.home
    private val windows = options.windows
    private val pid = options.pid

    /** The secret every request must carry. It is new for every window and every start. */
    val token: String = ByteArray(32).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }

    @Volatile var port = 0
        private set

    /** The lock file while it is written. */
    @Volatile var lockFile: LockFile? = null
        private set

    private val threads = Executors.newCachedThreadPool(daemon("brain-http"))
    private val scheduler: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor(daemon("brain-timer"))
    private var server: HttpServer? = null
    @Volatile private var stopped = false
    private val diffs = PendingDiffs(editor)
    val selection = SelectionWatch(editor::view, scheduler, options.selectionSettleMs)

    /** The terminal "Start in terminal" opened, while it is open. */
    @Volatile private var terminal: TerminalTab? = null

    private val routes: Map<String, (Call) -> Map<String, Any?>?> = mapOf(
        "GET /status" to { _ -> status() },
        "GET /selection" to { _ -> selectionNow() },
        "GET /selection/wait" to ::waitForSelection,
        "GET /diagnostics" to { call -> mapOf("diagnostics" to editor.problems(call.query["file"]?.let { absoluteFile(it, windows) }).map(::problemJson)) },
        "POST /open" to { call -> openFile(call.body) },
        "POST /diff" to ::showDiff,
        "POST /diff/close" to { call -> closeDiff(call.body) },
    )

    /** What a route gets of its request. */
    class Call(val query: Map<String, String>, val body: RequestBody, val exchange: Exchange)

    // ---------------------------------------------------------------- start and stop

    /** Starts the server and writes the lock file. Nothing happens once the bridge was stopped. */
    fun start() {
        synchronized(this) {
            if (stopped || server != null) return
            val started = HttpServer(threads, MAX_BODY_BYTES, ::serve)
            port = started.start()
            server = started
        }
        writeLockFile()
    }

    /** Closes every waiting diff, answers every held question, removes the lock file and stops the server. */
    @Synchronized
    fun stop() {
        if (stopped) return
        stopped = true
        diffs.closeAll()
        selection.stop()
        lockFile?.remove()
        lockFile = null
        // The answers above are written already: the connections can be cut.
        server?.stop()
        scheduler.shutdownNow()
        threads.shutdownNow()
    }

    // ---------------------------------------------------------------- lock file

    private fun ideName(): String = editor.ideName.ifBlank { "JetBrains IDE" }

    /**
     * Writes down where this window's server is and its token. Written again when the
     * folders of the project change.
     *
     * The IDE is asked before the lock is taken: answering may need the IDE's own thread,
     * and that thread may be the one stopping the bridge, which takes the lock too.
     */
    fun writeLockFile() {
        val name = ideName()
        val folders = editor.workspaceFolders()
        synchronized(this) {
            // The folders may change before the server listens, or after it stopped.
            if (port == 0 || stopped) return
            val lock = LockFile(env, home, port)
            try {
                lock.write(linkedMapOf("port" to port, "pid" to pid, "token" to token, "ideName" to name, "workspaceFolders" to folders))
                lockFile = lock
            } catch (failed: Exception) {
                editor.tell("brain will not find this window: ${lock.file} could not be written (${reason(failed)}).", warning = true)
            }
        }
    }

    /** What a terminal of this window is to know: the port, so that brain connects to this window and not to another one with the same folder. */
    fun terminalEnvironment(): Map<String, String> = if (port > 0) mapOf("BRAIN_IDE_PORT" to port.toString()) else emptyMap()

    // ---------------------------------------------------------------- requests

    private fun serve(exchange: Exchange) {
        try {
            answer(exchange)
        } catch (failed: Exception) {
            refuse(exchange, failed)
        }
    }

    /** Checks where a request is addressed to and its token, then hands it to its route. */
    private fun answer(exchange: Exchange) {
        val request = exchange.request
        if (!hostAllowed(request.headers["host"], port)) throw RequestProblem(403, "Only requests addressed to 127.0.0.1 are answered.")
        if (!sameToken(bearerToken(request.headers["authorization"]), token)) throw RequestProblem(401, "The token is missing or wrong.")
        val target = parseTarget(request.target) ?: throw RequestProblem(400, "The address of the request cannot be read.")
        val route = routes["${request.method} ${target.path}"] ?: throw RequestProblem(404, "There is nothing at ${request.method} ${target.path}.")
        val body = if (request.method == "POST") requestBody(request) else emptyMap()
        // A route that returns nothing answers by itself, later.
        route(Call(target.query, body, exchange))?.let { exchange.respond(200, JSON_HEADERS, Json.write(it)) }
    }

    private fun requestBody(request: HttpRequest): RequestBody {
        if (request.bodyTooLarge) throw RequestProblem(413, "The request is larger than 5 MB.")
        return parseBody(request.body.toString(Charsets.UTF_8))
    }

    /** Answers a request that failed with its error. Every route fails before its answer begins. */
    private fun refuse(exchange: Exchange, error: Exception) {
        val status = (error as? RequestProblem)?.status ?: 500
        val headers = if (status == 401) JSON_HEADERS + ("WWW-Authenticate" to "Bearer") else JSON_HEADERS
        exchange.respond(status, headers, Json.write(mapOf("error" to reason(error))))
    }

    private fun status(): Map<String, Any?> =
        linkedMapOf("protocol" to PROTOCOL_VERSION, "ideName" to ideName(), "pid" to pid, "workspaceFolders" to editor.workspaceFolders())

    // ---------------------------------------------------------------- selection

    private fun selectionNow(): Map<String, Any?> = selection.now().let { linkedMapOf("selection" to it.selection, "revision" to it.revision) }

    /**
     * Answers at once when the client does not know the current selection (`since` is not
     * the current revision), otherwise when it changes, or after `timeout` milliseconds
     * with `changed: false`.
     */
    private fun waitForSelection(call: Call): Map<String, Any?>? {
        val asked = call.query["timeout"]?.let(::jsNumber)
        val limit = if (asked != null && asked.isFinite()) asked.coerceIn(0.0, MAX_WAIT_MS.toDouble()).toLong() else DEFAULT_WAIT_MS
        selection.waitForChange(call.query["since"]?.let(::jsNumber), limit, call.exchange) { snapshot, changed ->
            val answer = linkedMapOf("selection" to snapshot.selection, "revision" to snapshot.revision, "changed" to changed)
            call.exchange.respond(200, JSON_HEADERS, Json.write(answer))
        }
        return null
    }

    // ---------------------------------------------------------------- diagnostics and files

    /** Brings a file to the front, with the cursor at the start of `line` (counted from 1) when one is named. */
    private fun openFile(body: RequestBody): Map<String, Any?> {
        val file = absoluteFile(body["file"], windows)
        val line = lineNumber(body["line"])
        val found = File(file)
        if (!found.exists()) throw RequestProblem(404, "There is no file $file.")
        if (found.isDirectory) throw RequestProblem(400, "$file is a folder, not a file.")
        editor.open(file, line)
        return mapOf("opened" to true)
    }

    // ---------------------------------------------------------------- diff

    /**
     * Shows a proposed change and answers when the user decided. The answer begins at once
     * and is kept alive with blanks, which JSON allows before a value; the client reads one
     * JSON object. The proposed side cannot be edited, so an accepted diff reports the
     * content as proposed.
     */
    private fun showDiff(call: Call): Map<String, Any?>? {
        val body = call.body
        val file = absoluteFile(body["file"], windows)
        val proposed = body["proposed"] as? String ?: throw RequestProblem(400, "\"proposed\" must be the new content of the file.")
        val id = diffIdFrom(body)
        val title = (body["title"] as? String)?.takeIf { it.isNotBlank() } ?: "${File(file).name} (brain)"
        val decided = diffs.register(id)
        val exchange = call.exchange
        // brain going away (the connection closes before the answer is complete) takes the diff back.
        exchange.onClose { diffs.decide(id, Outcome.CLOSED) }
        try {
            editor.showDiff(DiffView(id, file, proposed, title, isNew = !File(file).exists())) { outcome -> diffs.decide(id, outcome) }
        } catch (failed: Exception) {
            diffs.decide(id, Outcome.CLOSED)
            throw RequestProblem(500, "The diff could not be shown: ${reason(failed)}")
        }
        // When brain went away while the IDE was still opening the diff, it appeared after the attempt to take it away.
        if (!diffs.isPending(id)) editor.closeDiff(id)

        exchange.begin(200, JSON_HEADERS)
        exchange.write(" ")
        val heartbeat = scheduler.scheduleAtFixedRate({ exchange.write(" ") }, heartbeatMs, heartbeatMs, TimeUnit.MILLISECONDS)
        decided.thenAccept { outcome ->
            heartbeat.cancel(false)
            val answer = linkedMapOf<String, Any?>("id" to id, "outcome" to outcome.json)
            if (outcome == Outcome.ACCEPTED) answer["content"] = proposed
            exchange.end(Json.write(answer))
        }
        return null
    }

    /** brain takes a diff back, for instance because the user answered in the terminal. */
    private fun closeDiff(body: RequestBody): Map<String, Any?> {
        val id = body["id"] as? String
        return mapOf("closed" to (id != null && diffs.decide(id, Outcome.CLOSED)))
    }

    // ---------------------------------------------------------------- commands

    /** The command that starts brain; a setting, for those who do not have it on the PATH. */
    private fun brainCommand(): String {
        val configured = editor.configuredCommand()?.trim()
        return if (configured.isNullOrEmpty()) "brain" else configured
    }

    /**
     * "Start brain in terminal". A terminal opened before is brought to the front instead
     * of opening a second one. The terminal knows the port of this window by
     * [terminalEnvironment].
     */
    fun startInTerminal() {
        val open = terminal?.takeIf { it.isOpen } ?: editor.openTerminal("brain", brainCommand()).also { terminal = it }
        open.show()
    }

    /** "Insert file reference": types "@path#L10-20" for the file in front and its selection into the terminal, without sending it. */
    fun insertFileReference() {
        val front = editor.view().front ?: return editor.tell("Open a file first: there is nothing to refer to.", warning = true)
        val target = editor.activeTerminal() ?: terminal?.takeIf { it.isOpen }
            ?: return editor.tell("There is no terminal to type the reference into. Start brain first.", warning = true)
        target.type("${fileReference(front.path, editor.workspaceFolders(), front.selection)} ")
        target.show()
    }

    companion object {
        /** Raised when requests or answers change in a way an older brain would not understand. */
        const val PROTOCOL_VERSION = 1
        const val MAX_BODY_BYTES = 5 * 1024 * 1024
        /** How long a question about a change of the selection is held when the client names no time. */
        const val DEFAULT_WAIT_MS = 25_000L
        const val MAX_WAIT_MS = 60_000L
    }
}

/** What can be set instead of the real thing, for tests. */
class BridgeOptions(
    /** Changes of the selection are collected for this long, so that dragging the mouse is one change and not fifty. */
    val selectionSettleMs: Long = 100,
    /** A waiting diff sends a blank this often, so that the client knows the IDE is still there. */
    val heartbeatMs: Long = 15_000,
    val env: Map<String, String> = System.getenv(),
    val home: String = System.getProperty("user.home"),
    /** Whether paths are those of Windows. */
    val windows: Boolean = File.separator == "\\",
    val pid: Long = ProcessHandle.current().pid(),
)

/** A problem as brain is told it, with line and column counted from 1. Empty sources and codes are left out. */
fun problemJson(problem: Problem): Map<String, Any?> {
    val json = linkedMapOf<String, Any?>(
        "file" to problem.file,
        "line" to problem.line + 1,
        "column" to problem.column + 1,
        "severity" to problem.severity.json,
        "message" to problem.message,
    )
    problem.source?.takeIf { it.isNotEmpty() }?.let { json["source"] = it }
    problem.code?.takeIf { it.isNotEmpty() }?.let { json["code"] = it }
    return json
}

/** Threads that do not keep the IDE from closing. */
private fun daemon(name: String) = ThreadFactory { task -> Thread(task, name).apply { isDaemon = true } }
