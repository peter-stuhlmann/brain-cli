package brain.jetbrains.platform

import brain.jetbrains.core.TerminalTab
import com.intellij.openapi.project.Project
import com.intellij.openapi.wm.ToolWindow
import com.intellij.openapi.wm.ToolWindowManager
import com.intellij.terminal.ui.TerminalWidget
import com.intellij.ui.content.Content
import org.jetbrains.plugins.terminal.TerminalToolWindowFactory
import org.jetbrains.plugins.terminal.TerminalToolWindowManager

/**
 * The tabs of the IDE's terminal (the plugin "Terminal", bundled with every IDE of the
 * platform). Only called on the IDE's own thread, from the actions of the plugin.
 *
 * The port of the window is not handed to the tab here: [BrainTerminalCustomizer] puts it
 * into the environment of every terminal of the window, this one included.
 */
class IdeTerminals(private val project: Project) {
    /**
     * Opens a new tab in the terminal and runs `command` in it, once its shell is ready.
     *
     * The one way to do so that every IDE from 2023.3 on has is marked for removal in the
     * newest ones (their own way does not exist in the older ones). Should an IDE no longer
     * have it, the user is told what to do instead of the action failing silently.
     */
    fun open(name: String, command: String): TerminalTab {
        val widget = try {
            @Suppress("DEPRECATION")
            TerminalToolWindowManager.getInstance(project).createLocalShellWidget(project.basePath, name)
        } catch (missing: LinkageError) {
            throw IllegalStateException("This IDE does not let plugins open a terminal tab this way any more. Open a terminal and run: $command")
        }
        widget.executeCommand(command)
        return Tab(widget.asNewWidget())
    }

    /** The tab in front in the terminal, if the terminal has one. */
    fun active(): TerminalTab? {
        val content = toolWindow()?.contentManager?.selectedContent ?: return null
        return TerminalToolWindowManager.findWidgetByContent(content)?.let(::Tab)
    }

    private fun toolWindow(): ToolWindow? = ToolWindowManager.getInstance(project).getToolWindow(TerminalToolWindowFactory.TOOL_WINDOW_ID)

    private inner class Tab(private val widget: TerminalWidget) : TerminalTab {
        override val isOpen: Boolean get() = content() != null

        private fun content(): Content? =
            toolWindow()?.contentManager?.contents?.firstOrNull { TerminalToolWindowManager.findWidgetByContent(it) === widget }

        override fun show() {
            val window = toolWindow() ?: return
            content()?.let { window.contentManager.setSelectedContent(it) }
            window.activate { widget.requestFocus() }
        }

        override fun type(text: String) {
            widget.ttyConnector?.write(text)
        }
    }
}
