package brain.jetbrains.platform

import com.intellij.openapi.project.Project
import org.jetbrains.plugins.terminal.LocalTerminalCustomizer

/**
 * Puts `BRAIN_IDE_PORT` into the environment of every terminal this project window opens,
 * so that brain started there connects to this window by itself, and not to another one
 * with the same folder. The VS Code extension sets it in its own terminal only; here the
 * terminal of the window is the one place it can be set.
 */
class BrainTerminalCustomizer : LocalTerminalCustomizer() {
    override fun customizeCommandAndEnvironment(
        project: Project,
        workingDirectory: String?,
        command: Array<String>,
        envs: MutableMap<String, String>,
    ): Array<String> {
        project.getServiceIfCreated(BrainService::class.java)?.let { envs.putAll(it.bridge.terminalEnvironment()) }
        return command
    }
}
