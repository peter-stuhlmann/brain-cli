package brain.jetbrains.core

import java.nio.file.InvalidPathException
import java.nio.file.Path

/** The lines a selection covers, counted from 1. */
data class LineRange(val startLine: Int, val endLine: Int)

/**
 * The lines a selection covers. A selection that ends at the very start of a line does
 * not take that line in: whole lines selected with the mouse end there.
 */
fun lineRange(span: Span): LineRange {
    val endsBeforeLine = span.endColumn == 0 && span.endLine > span.startLine
    return LineRange(span.startLine + 1, span.endLine + if (endsBeforeLine) 0 else 1)
}

/** A file as it is named in a reference: relative to its project folder with forward slashes, or in full when it is in none. */
fun referencePath(file: String, folders: List<String>): String {
    val path = pathOf(file) ?: return file
    for (folder in folders.sortedByDescending { it.length }) {
        val root = pathOf(folder) ?: continue
        if (path != root && path.startsWith(root)) return root.relativize(path).joinToString("/")
    }
    return file
}

private fun pathOf(text: String): Path? =
    try {
        Path.of(text).normalize()
    } catch (invalid: InvalidPathException) {
        null
    }

/** What "Insert file reference" types: "@src/app.ts#L10-20", with quotes when the path has blanks. */
fun fileReference(file: String, folders: List<String>, span: Span): String {
    var lines = ""
    if (!span.isEmpty) {
        val (startLine, endLine) = lineRange(span)
        lines = if (startLine == endLine) "#L$startLine" else "#L$startLine-$endLine"
    }
    val reference = referencePath(file, folders) + lines
    return if (reference.any { it.isWhitespace() }) "@\"$reference\"" else "@$reference"
}
