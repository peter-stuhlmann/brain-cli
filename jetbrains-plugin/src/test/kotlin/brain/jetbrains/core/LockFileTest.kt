package brain.jetbrains.core

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.PosixFilePermissions

class LockFileTest {
    @TempDir
    lateinit var home: Path

    @Test
    fun `lies in BRAIN_CONFIG_DIR, or in brain's folder in the home folder when it is not set or empty`() {
        val other = home.resolve("config").toString()
        assertEquals(Path.of(other, "ide", "4000.json"), LockFile(mapOf("BRAIN_CONFIG_DIR" to other), "/nowhere", 4000).file)
        assertEquals(home.resolve(".brain").resolve("ide"), LockFile(emptyMap(), home.toString(), 4000).folder)
        assertEquals(home.resolve(".brain").resolve("ide"), LockFile(mapOf("BRAIN_CONFIG_DIR" to ""), home.toString(), 4000).folder)
    }

    @Test
    fun `is written as JSON, readable for the user alone, and removed again`() {
        val lock = LockFile(emptyMap(), home.toString(), 4000)
        lock.write(mapOf("port" to 4000, "token" to "secret"))
        assertEquals("{\"port\":4000,\"token\":\"secret\"}\n", Files.readString(lock.file))
        if (Files.getFileStore(lock.file).supportsFileAttributeView("posix")) {
            assertEquals("rw-------", PosixFilePermissions.toString(Files.getPosixFilePermissions(lock.file)))
            assertEquals("rwx------", PosixFilePermissions.toString(Files.getPosixFilePermissions(lock.folder)))
        }
        // Written again, as when the folders of the project change.
        lock.write(mapOf("port" to 4000))
        assertEquals("{\"port\":4000}\n", Files.readString(lock.file))
        assertTrue(Files.isWritable(lock.file))
        lock.remove()
        assertFalse(Files.exists(lock.file))
        lock.remove()
    }

    @Test
    fun `is left to brain when it cannot be removed`() {
        val lock = LockFile(emptyMap(), home.toString(), 4000)
        // A folder that is not empty in its place cannot be removed as a file.
        Files.createDirectories(lock.file.resolve("inside"))
        lock.remove()
        assertTrue(Files.isDirectory(lock.file))
    }
}
