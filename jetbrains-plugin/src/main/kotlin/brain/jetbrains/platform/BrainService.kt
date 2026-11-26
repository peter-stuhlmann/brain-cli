package brain.jetbrains.platform

import brain.jetbrains.core.Bridge
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.components.Service
import com.intellij.openapi.editor.EditorFactory
import com.intellij.openapi.editor.event.CaretEvent
import com.intellij.openapi.editor.event.CaretListener
import com.intellij.openapi.editor.event.SelectionEvent
import com.intellij.openapi.editor.event.SelectionListener
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.fileEditor.FileEditorManagerEvent
import com.intellij.openapi.fileEditor.FileEditorManagerListener
import com.intellij.openapi.project.Project
import com.intellij.openapi.roots.ModuleRootEvent
import com.intellij.openapi.roots.ModuleRootListener
import com.intellij.openapi.vfs.VirtualFile

/**
 * The bridge of one project window, from the moment the project is open until it closes.
 *
 * It tells the bridge whenever the cursor moves, a file is opened, closed or brought to
 * the front, and when the folders of the project change. Being a disposable service of the
 * project, it is disposed when the project closes: the bridge stops and removes its lock
 * file then.
 */
@Service(Service.Level.PROJECT)
class BrainService(project: Project) : Disposable {
    private val editor = IdeEditor(project)
    val bridge = Bridge(editor)

    /** Starts the server, writes the lock file and listens to the IDE. Called once the project is open. */
    fun start() {
        bridge.start()
        val changed = { bridge.selection.mayHaveChanged() }
        val multicaster = EditorFactory.getInstance().eventMulticaster
        multicaster.addSelectionListener(object : SelectionListener {
            override fun selectionChanged(event: SelectionEvent) = changed()
        }, this)
        multicaster.addCaretListener(object : CaretListener {
            override fun caretPositionChanged(event: CaretEvent) = changed()
        }, this)
        val connection = editor.project.messageBus.connect(this)
        connection.subscribe(FileEditorManagerListener.FILE_EDITOR_MANAGER, object : FileEditorManagerListener {
            override fun fileOpened(source: FileEditorManager, file: VirtualFile) = changed()
            override fun fileClosed(source: FileEditorManager, file: VirtualFile) = changed()
            override fun selectionChanged(event: FileEditorManagerEvent) = changed()
        })
        connection.subscribe(ModuleRootListener.TOPIC, object : ModuleRootListener {
            // Writing a file is not for the IDE's own thread.
            override fun rootsChanged(event: ModuleRootEvent) {
                ApplicationManager.getApplication().executeOnPooledThread { bridge.writeLockFile() }
            }
        })
    }

    /** Every diff that waits is closed by the bridge as it stops: the IDE is told to take each away. */
    override fun dispose() {
        bridge.stop()
    }
}
