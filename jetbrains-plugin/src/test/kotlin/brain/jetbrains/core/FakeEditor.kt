package brain.jetbrains.core

import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicInteger

/**
 * A stand-in for the IDE: what it shows is set by the tests, and what the bridge asks of
 * it is written down. The real adapter (`brain.jetbrains.platform.IdeEditor`) does the
 * same on the IntelliJ Platform.
 */
class FakeEditor(@Volatile var folders: List<String>) : EditorApi {
    @Volatile override var ideName = "Fake Storm"

    @Volatile var current = EditorView(emptyList(), null)
    @Volatile var viewFailure: Exception? = null
    @Volatile var problems: List<Problem> = emptyList()

    val opened = CopyOnWriteArrayList<Pair<String, Int?>>()
    @Volatile var openFailure: Exception? = null

    /** A diff as the IDE shows it, with the buttons the user would press. */
    class Shown(val diff: DiffView, val decide: (Outcome) -> Unit)

    val shown = CopyOnWriteArrayList<Shown>()
    val closedDiffs = CopyOnWriteArrayList<String>()
    val diffRequests = AtomicInteger()
    @Volatile var diffFailure: Exception? = null
    /** While set, showing a diff waits for it, as a slow IDE would. */
    @Volatile var diffGate: CountDownLatch? = null

    val terminals = CopyOnWriteArrayList<FakeTerminal>()
    @Volatile var active: FakeTerminal? = null
    @Volatile var command: String? = null
    val messages = CopyOnWriteArrayList<String>()
    val warnings = CopyOnWriteArrayList<Boolean>()

    override fun workspaceFolders(): List<String> = folders

    override fun view(): EditorView {
        viewFailure?.let { throw it }
        return current
    }

    override fun problems(file: String?): List<Problem> = if (file == null) problems else problems.filter { it.file == file }

    override fun open(file: String, line: Int?) {
        openFailure?.let { throw it }
        opened.add(file to line)
    }

    override fun showDiff(diff: DiffView, decided: (Outcome) -> Unit) {
        diffRequests.incrementAndGet()
        diffFailure?.let { throw it }
        diffGate?.await()
        shown.add(Shown(diff, decided))
    }

    override fun closeDiff(id: String) {
        closedDiffs.add(id)
        shown.removeIf { it.diff.id == id }
    }

    override fun openTerminal(name: String, command: String): TerminalTab = FakeTerminal(name, command).also { terminals.add(it) }

    override fun activeTerminal(): TerminalTab? = active

    override fun configuredCommand(): String? = command

    override fun tell(message: String, warning: Boolean) {
        messages.add(message)
        warnings.add(warning)
    }

    /** Puts `file` in front, with `selected` selected in it. */
    fun front(file: String, selection: Span = Span(0, 0, 0, 0), selected: String = "", open: List<String> = listOf(file)) {
        current = EditorView(open, FrontFile(file, selection, selected))
    }

    /** The user presses a button of the diff in front. */
    fun press(outcome: Outcome, index: Int = 0) = shown[index].decide(outcome)
}

class FakeTerminal(val name: String, val command: String) : TerminalTab {
    @Volatile override var isOpen = true
    @Volatile var shown = 0
    val typed = CopyOnWriteArrayList<String>()

    override fun show() {
        shown += 1
    }

    override fun type(text: String) {
        typed.add(text)
    }
}
