package brain.jetbrains.platform

import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.components.PersistentStateComponent
import com.intellij.openapi.components.Service
import com.intellij.openapi.components.State
import com.intellij.openapi.components.Storage
import com.intellij.openapi.options.Configurable
import com.intellij.ui.components.JBTextField
import com.intellij.util.ui.FormBuilder
import javax.swing.JComponent
import javax.swing.JPanel

/**
 * The command "Start brain in Terminal" runs, for those who do not have `brain` on the
 * PATH. It is a setting of the IDE, not of a project: a project someone else wrote must
 * not decide what runs in the terminal.
 */
@Service(Service.Level.APP)
@State(name = "BrainSettings", storages = [Storage("brain.xml")])
class BrainSettings : PersistentStateComponent<BrainSettings.Saved> {
    class Saved {
        var command: String = "brain"
    }

    private var saved = Saved()

    var command: String
        get() = saved.command
        set(value) {
            saved.command = value
        }

    override fun getState(): Saved = saved

    override fun loadState(state: Saved) {
        saved = state
    }

    companion object {
        fun getInstance(): BrainSettings = ApplicationManager.getApplication().getService(BrainSettings::class.java)
    }
}

/** Settings | Tools | brain. */
class BrainConfigurable : Configurable {
    private val field = JBTextField()

    override fun getDisplayName(): String = "brain"

    override fun createComponent(): JComponent =
        FormBuilder.createFormBuilder()
            .addLabeledComponent("Command that starts brain:", field)
            .addComponentFillVertically(JPanel(), 0)
            .panel

    override fun isModified(): Boolean = field.text.trim() != BrainSettings.getInstance().command

    override fun apply() {
        BrainSettings.getInstance().command = field.text.trim()
    }

    override fun reset() {
        field.text = BrainSettings.getInstance().command
    }
}
