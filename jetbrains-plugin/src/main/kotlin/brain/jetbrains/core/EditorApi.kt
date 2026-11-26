package brain.jetbrains.core

/**
 * The part of the IDE the bridge uses, and nothing more.
 *
 * The bridge is written against this, not against the IntelliJ Platform: the plugin hands
 * in an adapter that calls the real IDE (`brain.jetbrains.platform`), and the tests hand
 * in a stand-in. All methods may be called from any thread; the adapter moves to the
 * IDE's own thread where the platform requires it.
 */
interface EditorApi {
    /** The name of the IDE, as in "PhpStorm". */
    val ideName: String

    /** The folders of the project on disk, in full. */
    fun workspaceFolders(): List<String>

    /** The open files and the file in front, with what is selected in it. */
    fun view(): EditorView

    /** The problems the IDE found: in `file` (a full path), or in all files when it is null. */
    fun problems(file: String?): List<Problem>

    /** Brings `file` to the front, with the cursor at the start of `line` (counted from 1) when one is named. */
    fun open(file: String, line: Int?)

    /**
     * Shows a proposed change and returns once it is shown. `decided` is to be called when
     * the user accepts, rejects or closes it; more than one call does no harm.
     */
    fun showDiff(diff: DiffView, decided: (Outcome) -> Unit)

    /** Takes a diff away that is shown, or about to be; nothing when it is not. */
    fun closeDiff(id: String)

    /** Opens a terminal named `name` that runs `command`. */
    fun openTerminal(name: String, command: String): TerminalTab

    /** The terminal in front, if there is one. */
    fun activeTerminal(): TerminalTab?

    /** The command the user set for starting brain; null or blank when none is set. */
    fun configuredCommand(): String?

    /** Tells the user something, without waiting for an answer. */
    fun tell(message: String, warning: Boolean)
}

/** A place in a document, counted from 0 as the IDE does. A selection that is a mere cursor is empty. */
data class Span(val startLine: Int, val startColumn: Int, val endLine: Int, val endColumn: Int) {
    val isEmpty: Boolean get() = startLine == endLine && startColumn == endColumn
}

/** The file in front: its full path, what is selected in it and where. */
data class FrontFile(val path: String, val selection: Span, val selectedText: String)

/** What the user sees: the files open in tabs, in their order, and the file in front, when that is a file on disk. */
data class EditorView(val openFiles: List<String>, val front: FrontFile?)

enum class Severity(val json: String) {
    ERROR("error"),
    WARNING("warning"),
    INFO("info"),
    HINT("hint"),
    ;

    companion object {
        /** The severity of a problem by the IDE's own ranking: `value` against the levels of an error, a warning and a weak warning. */
        fun ranked(value: Int, error: Int, warning: Int, weakWarning: Int): Severity =
            when {
                value >= error -> ERROR
                value >= warning -> WARNING
                value >= weakWarning -> INFO
                else -> HINT
            }
    }
}

/** A problem the IDE found, with line and column counted from 0. */
data class Problem(
    val file: String,
    val line: Int,
    val column: Int,
    val severity: Severity,
    val message: String,
    val source: String? = null,
    val code: String? = null,
)

/** A proposed change as the IDE is to show it. `isNew` when the file does not exist yet: the left side is empty then. */
data class DiffView(val id: String, val file: String, val proposed: String, val title: String, val isNew: Boolean)

enum class Outcome(val json: String) {
    ACCEPTED("accepted"),
    REJECTED("rejected"),
    CLOSED("closed"),
}

/** A terminal tab of the IDE. */
interface TerminalTab {
    /** False once the user closed it. */
    val isOpen: Boolean

    fun show()

    /** Types `text` into the terminal, without pressing Enter. */
    fun type(text: String)
}
