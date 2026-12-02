package brain.jetbrains.platform

import brain.jetbrains.core.Bridge
import com.intellij.openapi.actionSystem.ActionManager
import com.intellij.openapi.project.DumbAware
import com.intellij.openapi.project.Project
import com.intellij.openapi.wm.ToolWindow
import com.intellij.openapi.wm.ToolWindowFactory
import com.intellij.ui.content.ContentFactory
import com.intellij.ui.dsl.builder.panel

/**
 * The tool window "brain", with its icon in the tool window bar: a short explanation and
 * buttons that start brain in a terminal tab or type a file reference into it. The start
 * action is also in the window's title bar.
 */
class BrainToolWindowFactory : ToolWindowFactory, DumbAware {
    override fun createToolWindowContent(project: Project, toolWindow: ToolWindow) {
        val content = panel {
            row {
                text("Start brain in a terminal tab of this window. It sees the file in front and what you select, and shows its changes as a diff to accept or reject.", 40)
            }
            row {
                button("Start brain in Terminal") { runOnBridge(project, Bridge::startInTerminal) }
            }
            row {
                text("Select lines in a file, then type a reference to them into brain's input.", 40)
            }
            row {
                button("Insert File Reference") { runOnBridge(project, Bridge::insertFileReference) }
            }
            row {
                comment("Ctrl+Alt+Shift+B starts brain or brings its terminal to the front.")
            }
        }
        toolWindow.contentManager.addContent(ContentFactory.getInstance().createContent(content, null, false))
        ActionManager.getInstance().getAction("brain.start")?.let { toolWindow.setTitleActions(listOf(it)) }
    }
}
