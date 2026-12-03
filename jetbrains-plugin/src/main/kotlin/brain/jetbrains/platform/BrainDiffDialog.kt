package brain.jetbrains.platform

import brain.jetbrains.core.DiffView
import brain.jetbrains.core.Outcome
import com.intellij.diff.DiffContentFactory
import com.intellij.diff.DiffManager
import com.intellij.diff.requests.SimpleDiffRequest
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileTypes.FileTypeManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.DialogWrapper
import com.intellij.openapi.util.text.StringUtil
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.util.ui.JBUI
import java.awt.event.ActionEvent
import javax.swing.AbstractAction
import javax.swing.Action
import javax.swing.JComponent

/**
 * A proposed change of brain in the IDE's diff view: the file as the IDE has it on the
 * left (nothing for a new file), the proposed content on the right. Neither side can be
 * edited: the left is a copy, since what is typed there would change the file behind brain's
 * back, and the right is what brain gets back as it proposed it. No button is the default:
 * Enter in the diff view accepts nothing.
 *
 * It is a window of its own that does not block the IDE, so that its end is known for
 * sure: "Accept" and "Reject" report their outcome, closing the window in any other way
 * (Escape, its close button, or brain taking the change back) counts as "closed".
 */
class BrainDiffDialog(
    project: Project,
    diff: DiffView,
    /** The file on the left; null for a file that does not exist yet. */
    original: VirtualFile?,
    private val decided: (Outcome) -> Unit,
) : DialogWrapper(project, true, IdeModalityType.MODELESS) {
    private val panel = DiffManager.getInstance().createRequestPanel(project, disposable, null)
    private val reject = object : AbstractAction("Reject") {
        override fun actionPerformed(event: ActionEvent) = close(REJECT_EXIT_CODE)
    }

    init {
        title = diff.title
        setOKButtonText("Accept")
        okAction.putValue(DEFAULT_ACTION, null)
        val contents = DiffContentFactory.getInstance()
        val fileType = FileTypeManager.getInstance().getFileTypeByFileName(diff.file)
        val document = original?.let { FileDocumentManager.getInstance().getDocument(it) }
        val left = when {
            original == null -> contents.createEmpty()
            // A file that is no text is shown as the IDE can; nothing can be typed into it.
            document == null -> contents.create(project, original)
            else -> contents.create(project, document.text, original.fileType).also { it.document.setReadOnly(true) }
        }
        // IDE documents know only "\n"; the content brain gets back is the one it proposed, unchanged.
        val right = contents.create(project, StringUtil.convertLineSeparators(diff.proposed), fileType)
        right.document.setReadOnly(true)
        panel.setRequest(SimpleDiffRequest(diff.title, left, right, if (original != null) "In the IDE" else "New file", "Proposed by brain"))
        init()
    }

    override fun createCenterPanel(): JComponent = panel.component.apply { preferredSize = JBUI.size(1000, 700) }

    override fun getPreferredFocusedComponent(): JComponent? = panel.preferredFocusedComponent

    override fun getDimensionServiceKey(): String = "brain.diff"

    override fun createActions(): Array<Action> = arrayOf(okAction, reject)

    /** Every way the window closes ends here, once. */
    override fun dispose() {
        decided(
            when (exitCode) {
                OK_EXIT_CODE -> Outcome.ACCEPTED
                REJECT_EXIT_CODE -> Outcome.REJECTED
                else -> Outcome.CLOSED
            },
        )
        super.dispose()
    }

    /** Closes the window as "closed"; one that is closed already stays so. */
    fun closeQuietly() {
        if (!isDisposed) close(CANCEL_EXIT_CODE)
    }

    private companion object {
        const val REJECT_EXIT_CODE = DialogWrapper.NEXT_USER_EXIT_CODE
    }
}
