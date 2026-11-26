package brain.jetbrains.core

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotSame
import org.junit.jupiter.api.Test

/** "Start brain in Terminal" and "Insert File Reference". */
class BridgeCommandsTest : BridgeFixture() {
    @Test
    fun `starts brain in a terminal tab, and brings that one to the front the next time`() {
        val (fake, bridge) = started()
        bridge.startInTerminal()
        val terminal = fake.terminals.single()
        assertEquals(listOf("brain", "brain", 1), listOf(terminal.name, terminal.command, terminal.shown))

        bridge.startInTerminal()
        assertEquals(listOf(1, 2), listOf(fake.terminals.size, terminal.shown))

        // Once it was closed a new one is opened, with the command from the settings.
        terminal.isOpen = false
        fake.command = " node /opt/brain/dist/cli.js "
        bridge.startInTerminal()
        assertEquals(2, fake.terminals.size)
        assertNotSame(terminal, fake.terminals[1])
        assertEquals("node /opt/brain/dist/cli.js", fake.terminals[1].command)

        fake.command = "  "
        fake.terminals[1].isOpen = false
        bridge.startInTerminal()
        assertEquals("brain", fake.terminals[2].command)
    }

    @Test
    fun `types the file and the selected lines into the terminal in front, or into the one of brain`() {
        val (fake, bridge) = started()
        val file = write("src/app.ts", "zero\none\ntwo\nthree\n")
        fake.front(file, Span(9, 2, 19, 5), "…")
        bridge.startInTerminal()
        val own = fake.terminals.single()
        bridge.insertFileReference()
        assertEquals(listOf("@src/app.ts#L10-20 "), own.typed.toList())
        assertEquals(2, own.shown)

        val front = FakeTerminal("other", "")
        fake.active = front
        fake.front(file, Span(1, 0, 2, 0), "one\n")
        bridge.insertFileReference()
        assertEquals(listOf("@src/app.ts#L2 "), front.typed.toList())
        assertEquals(emptyList<String>(), fake.messages.toList())
    }

    @Test
    fun `says what is missing when there is no file or no terminal`() {
        val (fake, bridge) = started()
        bridge.insertFileReference()
        fake.front(write("a.ts", ""))
        bridge.insertFileReference()
        // A terminal of brain that was closed is none.
        bridge.startInTerminal()
        fake.terminals.single().isOpen = false
        bridge.insertFileReference()
        assertEquals(
            listOf("Open a file first: there is nothing to refer to.", "There is no terminal to type the reference into. Start brain first.", "There is no terminal to type the reference into. Start brain first."),
            fake.messages.toList(),
        )
        assertEquals(listOf(true, true, true), fake.warnings.toList())
    }
}
