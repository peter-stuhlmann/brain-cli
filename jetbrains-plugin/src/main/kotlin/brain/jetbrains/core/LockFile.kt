package brain.jetbrains.core

import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.Path

/**
 * The lock file `<brain's folder>/ide/<port>.json`, which tells brain where the server of
 * a project window is and the token it wants. brain's folder is `BRAIN_CONFIG_DIR`, or
 * `.brain` in the home folder: the same rule as in brain itself.
 */
class LockFile(env: Map<String, String>, home: String, port: Int) {
    val folder: Path = Path.of(env["BRAIN_CONFIG_DIR"]?.takeIf { it.isNotEmpty() } ?: Path.of(home, ".brain").toString(), "ide")
    val file: Path = folder.resolve("$port.json")

    /**
     * Writes `content`, readable for the user alone. The file is made private while it is
     * still empty, so the token is never readable for others, not even for a moment. Where
     * the system has no such rights (Windows), the user's own folder keeps it private.
     */
    fun write(content: Map<String, Any?>) {
        Files.createDirectories(folder)
        ownerOnly(folder.toFile(), folder = true)
        Files.write(file, ByteArray(0))
        ownerOnly(file.toFile(), folder = false)
        Files.writeString(file, Json.write(content) + "\n")
    }

    /** Removes the file. One that cannot be removed is left: brain removes lock files whose process is gone. */
    fun remove() {
        try {
            Files.deleteIfExists(file)
        } catch (failed: IOException) {
            // left to brain
        }
    }

    /** Takes every right away from others, and gives the owner reading and writing, and for a folder entering it. */
    private fun ownerOnly(file: File, folder: Boolean) {
        file.setReadable(false, false)
        file.setWritable(false, false)
        file.setExecutable(false, false)
        file.setReadable(true, true)
        file.setWritable(true, true)
        file.setExecutable(folder, true)
    }
}
