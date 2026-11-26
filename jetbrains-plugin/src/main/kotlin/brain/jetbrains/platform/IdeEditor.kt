package brain.jetbrains.platform

import brain.jetbrains.core.DiffView
import brain.jetbrains.core.EditorApi
import brain.jetbrains.core.EditorView
import brain.jetbrains.core.FrontFile
import brain.jetbrains.core.Outcome
import brain.jetbrains.core.Problem
import brain.jetbrains.core.Severity
import brain.jetbrains.core.Span
import brain.jetbrains.core.TerminalTab
import com.intellij.codeInsight.daemon.impl.DaemonCodeAnalyzerEx
import com.intellij.codeInsight.daemon.impl.HighlightInfo
import com.intellij.lang.annotation.HighlightSeverity
import com.intellij.notification.NotificationGroupManager
import com.intellij.notification.NotificationType
import com.intellij.openapi.application.ApplicationNamesInfo
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.util.Computable
import com.intellij.openapi.editor.Document
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.fileEditor.OpenFileDescriptor
import com.intellij.openapi.project.Project
import com.intellij.openapi.roots.ProjectRootManager
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.openapi.vfs.VirtualFile
import java.nio.file.Path
import java.util.concurrent.ConcurrentHashMap

/**
 * The bridge's view of one project window, on the IntelliJ Platform.
 *
 * Only translation lives here: what to do with it is decided in `brain.jetbrains.core`,
 * which is tested without an IDE. Everything that looks at editors runs on the IDE's own
 * thread ([lookOnEdt]); everything that changes the UI is queued there ([later]).
 */
class IdeEditor(val project: Project) : EditorApi {
    private val diffs = ConcurrentHashMap<String, BrainDiffDialog>()
    private val terminals = IdeTerminals(project)

    override val ideName: String get() = ApplicationNamesInfo.getInstance().fullProductName

    override fun workspaceFolders(): List<String> = reading {
        if (project.isDisposed) return@reading emptyList()
        val roots = ProjectRootManager.getInstance(project).contentRoots.filter { it.isInLocalFileSystem }.map(::pathOf)
        // A project without modules (rare) still has its folder.
        roots.ifEmpty { listOfNotNull(project.basePath?.let { Path.of(it).toString() }) }
    }

    override fun view(): EditorView = lookOnEdt {
        val manager = FileEditorManager.getInstance(project)
        val open = manager.openFiles.filter { it.isInLocalFileSystem }.map(::pathOf).distinct()
        val editor = manager.selectedTextEditor
        val file = editor?.let { FileDocumentManager.getInstance().getFile(it.document) }
        if (editor == null || file == null || !file.isInLocalFileSystem) return@lookOnEdt EditorView(open, null)
        val document = editor.document
        val model = editor.selectionModel
        val span = Span(
            document.getLineNumber(model.selectionStart),
            model.selectionStart - document.getLineStartOffset(document.getLineNumber(model.selectionStart)),
            document.getLineNumber(model.selectionEnd),
            model.selectionEnd - document.getLineStartOffset(document.getLineNumber(model.selectionEnd)),
        )
        EditorView(open, FrontFile(pathOf(file), span, model.selectedText.orEmpty()))
    }

    /**
     * The errors, warnings and weak warnings the IDE has highlighted. It highlights only
     * files that are open in an editor, and only once it has analysed them: a file that is
     * not open has no problems here, however many it has.
     */
    override fun problems(file: String?): List<Problem> = lookOnEdt {
        reading {
            val files = if (file == null) FileEditorManager.getInstance(project).openFiles.toList() else listOfNotNull(knownFile(file))
            files.filter { it.isInLocalFileSystem }.flatMap { found ->
                FileDocumentManager.getInstance().getCachedDocument(found)?.let { problemsOf(pathOf(found), it) }.orEmpty()
            }
        }
    }

    private fun problemsOf(path: String, document: Document): List<Problem> {
        val found = mutableListOf<Problem>()
        DaemonCodeAnalyzerEx.processHighlights(document, project, HighlightSeverity.WEAK_WARNING, 0, document.textLength) { info ->
            problemOf(path, document, info)?.let(found::add)
            true
        }
        return found.distinct()
    }

    private fun problemOf(path: String, document: Document, info: HighlightInfo): Problem? {
        val message = info.description?.takeIf { it.isNotBlank() } ?: return null
        val offset = info.startOffset.coerceIn(0, document.textLength)
        val line = document.getLineNumber(offset)
        val severity = Severity.ranked(info.severity.myVal, HighlightSeverity.ERROR.myVal, HighlightSeverity.WARNING.myVal, HighlightSeverity.WEAK_WARNING.myVal)
        return Problem(path, line, offset - document.getLineStartOffset(line), severity, message, code = info.inspectionToolId)
    }

    override fun open(file: String, line: Int?) = later {
        val found = findFile(file) ?: return@later tell("brain wanted to open $file, but the IDE cannot find it.", warning = true)
        val place = if (line == null) OpenFileDescriptor(project, found) else OpenFileDescriptor(project, found, line - 1, 0)
        place.navigate(true)
    }

    override fun showDiff(diff: DiffView, decided: (Outcome) -> Unit) = later {
        try {
            val dialog = BrainDiffDialog(project, diff, findFile(diff.file).takeUnless { diff.isNew }) { outcome ->
                diffs.remove(diff.id)
                decided(outcome)
            }
            diffs[diff.id] = dialog
            dialog.show()
        } catch (failed: Exception) {
            diffs.remove(diff.id)
            decided(Outcome.CLOSED)
            tell("brain could not show its proposed change to ${diff.file}: ${failed.message}", warning = true)
        }
    }

    /** Queued like [showDiff], so a diff taken back while it is still being opened is closed once it is open. */
    override fun closeDiff(id: String) = later {
        diffs.remove(id)?.closeQuietly()
    }

    override fun openTerminal(name: String, command: String): TerminalTab = terminals.open(name, command)

    override fun activeTerminal(): TerminalTab? = terminals.active()

    override fun configuredCommand(): String? = BrainSettings.getInstance().command

    override fun tell(message: String, warning: Boolean) {
        if (project.isDisposed) return
        NotificationGroupManager.getInstance().getNotificationGroup("brain")
            .createNotification(message, if (warning) NotificationType.WARNING else NotificationType.INFORMATION)
            .notify(project)
    }

    private fun findFile(file: String): VirtualFile? = LocalFileSystem.getInstance().refreshAndFindFileByNioFile(Path.of(file))

    /** Without looking at the disk again, which is not allowed while reading: a file the IDE does not know of has no problems anyway. */
    private fun knownFile(file: String): VirtualFile? = LocalFileSystem.getInstance().findFileByNioFile(Path.of(file))

    /** Runs `task` with read access to the project's model, from any thread. */
    private fun <T> reading(task: () -> T): T = ApplicationManager.getApplication().runReadAction(Computable { task() })

    /** The path as brain names it: with the separators of the system, as Node's `path` writes it. */
    private fun pathOf(file: VirtualFile): String = Path.of(file.path).toString()
}
