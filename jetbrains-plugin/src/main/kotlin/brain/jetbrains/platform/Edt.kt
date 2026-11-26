package brain.jetbrains.platform

import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ModalityState
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/** How long a request of brain waits for the IDE's own thread before it gives up. */
private const val EDT_TIMEOUT_SECONDS = 5L

/**
 * Runs `task` on the IDE's own thread (the EDT) and returns what it returns. Editors and
 * their carets may only be looked at there. A request of brain must not hang when the
 * IDE is busy: after a few seconds it fails, and brain asks again later.
 *
 * Only for looking: `ModalityState.any()` lets it run while a modal dialog is open too,
 * which is allowed only for tasks that change nothing.
 */
internal fun <T> lookOnEdt(task: () -> T): T {
    val application = ApplicationManager.getApplication()
    if (application.isDispatchThread) return task()
    val result = CompletableFuture<T>()
    application.invokeLater({
        try {
            result.complete(task())
        } catch (failed: Throwable) {
            result.completeExceptionally(failed)
        }
    }, ModalityState.any())
    return try {
        result.get(EDT_TIMEOUT_SECONDS, TimeUnit.SECONDS)
    } catch (failed: ExecutionException) {
        throw failed.cause ?: failed
    } catch (busy: TimeoutException) {
        throw IllegalStateException("The IDE is busy: it did not answer within $EDT_TIMEOUT_SECONDS seconds.")
    }
}

/** Runs `task` on the IDE's own thread later, when no modal dialog is in the way. For what changes the UI. */
internal fun later(task: () -> Unit) {
    ApplicationManager.getApplication().invokeLater(task, ModalityState.defaultModalityState())
}
