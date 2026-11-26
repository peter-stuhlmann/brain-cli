package brain.jetbrains.core

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.File
import java.nio.file.Path

class ReferencesTest {
    @TempDir
    lateinit var work: Path

    private fun inside(vararg names: String) = names.fold(work.toFile()) { folder, name -> File(folder, name) }.path

    @Test
    fun `counts the lines of a selection from 1, without a line it only touches at its start`() {
        assertEquals(LineRange(2, 4), lineRange(Span(1, 1, 3, 2)))
        assertEquals(LineRange(1, 2), lineRange(Span(0, 0, 2, 0)))
        assertEquals(LineRange(1, 1), lineRange(Span(0, 0, 0, 0)))
    }

    @Test
    fun `names a file by the deepest project folder it is in, with forward slashes`() {
        val folders = listOf(work.toString(), inside("packages", "app"))
        assertEquals("src/main.ts", referencePath(inside("packages", "app", "src", "main.ts"), folders))
        assertEquals("packages/lib/a.ts", referencePath(inside("packages", "lib", "a.ts"), folders))
        // A folder itself, a file outside every folder, and paths that are none, are named as they are.
        assertEquals(work.toString(), referencePath(work.toString(), folders))
        val outside = work.parent.resolve("elsewhere.ts").toString()
        assertEquals(outside, referencePath(outside, folders))
        assertEquals("a\u0000b", referencePath("a\u0000b", folders))
        // A folder that is no path is skipped; it is longer than the project folder, so it is looked at first.
        assertEquals("src/a.ts", referencePath(inside("src", "a.ts"), listOf("bad\u0000" + "x".repeat(300), work.toString())))
    }

    @Test
    fun `types the file and its selected lines, in quotes when there are blanks`() {
        val folders = listOf(work.toString())
        val file = inside("src", "app.ts")
        assertEquals("@src/app.ts#L10-20", fileReference(file, folders, Span(9, 2, 19, 5)))
        assertEquals("@src/app.ts#L2", fileReference(file, folders, Span(1, 0, 2, 0)))
        assertEquals("@src/app.ts", fileReference(file, folders, Span(3, 1, 3, 1)))
        assertEquals("@\"my docs/read me.md#L1-5\"", fileReference(inside("my docs", "read me.md"), folders, Span(0, 0, 4, 1)))
    }
}
