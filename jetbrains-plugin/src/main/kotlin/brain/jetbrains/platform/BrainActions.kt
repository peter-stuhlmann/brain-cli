package brain.jetbrains.platform

import brain.jetbrains.core.Bridge
import com.intellij.notification.NotificationGroupManager
import com.intellij.notification.NotificationType
import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.components.service
import com.intellij.openapi.project.DumbAware
import com.intellij.openapi.project.Project

/** An action of the plugin: there in every project window, and done by the bridge of that window. */
abstract class BrainAction(private val run: (Bridge) -> Unit) : AnAction(), DumbAware {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT

    override fun update(event: AnActionEvent) {
        event.presentation.isEnabledAndVisible = event.project != null
    }

    override fun actionPerformed(event: AnActionEvent) {
        val project = event.project ?: return
        runOnBridge(project, run)
    }
}

/** Has the bridge of the project's window do something; what goes wrong is shown as a notification. */
fun runOnBridge(project: Project, run: (Bridge) -> Unit) {
    try {
        run(project.service<BrainService>().bridge)
    } catch (failed: Exception) {
        NotificationGroupManager.getInstance().getNotificationGroup("brain")
            .createNotification(failed.message ?: failed.toString(), NotificationType.WARNING)
            .notify(project)
    }
}

/** "Start brain in Terminal" (Ctrl+Alt+Shift+B): opens a terminal tab and starts brain in it, or brings the one opened before to the front. */
class StartBrainAction : BrainAction(Bridge::startInTerminal)

/** "Insert File Reference": types "@path#L10-20" for the file in front and its selection into the terminal. */
class InsertReferenceAction : BrainAction(Bridge::insertFileReference)
