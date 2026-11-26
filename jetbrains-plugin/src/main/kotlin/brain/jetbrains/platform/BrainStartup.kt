package brain.jetbrains.platform

import com.intellij.openapi.components.service
import com.intellij.openapi.project.Project
import com.intellij.openapi.startup.ProjectActivity

/** Starts the bridge of a project once the project is open. */
class BrainStartup : ProjectActivity {
    override suspend fun execute(project: Project) {
        project.service<BrainService>().start()
    }
}
