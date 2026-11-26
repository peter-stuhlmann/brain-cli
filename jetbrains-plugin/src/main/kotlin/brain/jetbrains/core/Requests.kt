package brain.jetbrains.core

import java.io.File
import java.net.URLDecoder
import java.security.MessageDigest
import java.util.UUID

/** How requests from brain are read and checked, apart from what they ask for: the same rules as in the VS Code extension. */

/** The JSON object a request carries. */
typealias RequestBody = Map<String, Any?>

/** A request that is not served, with the HTTP status that says why. */
class RequestProblem(val status: Int, message: String) : Exception(message)

val JSON_HEADERS = mapOf("Content-Type" to "application/json; charset=utf-8", "Cache-Control" to "no-store")

/** What an error says; its kind when it says nothing. */
fun reason(error: Throwable): String = error.message ?: error.javaClass.simpleName

/** The token of an `Authorization: Bearer …` header; empty when there is none. */
fun bearerToken(header: String?): String {
    val match = BEARER.find(header.orEmpty().trim()) ?: return ""
    return match.groupValues[1]
}

private val BEARER = Regex("^Bearer\\s+(\\S+)$", RegexOption.IGNORE_CASE)

/** True when `given` is the token. Both are hashed first, so the comparison takes the same time whatever was sent. */
fun sameToken(given: String, token: String): Boolean {
    fun digest(text: String) = MessageDigest.getInstance("SHA-256").digest(text.toByteArray(Charsets.UTF_8))
    return MessageDigest.isEqual(digest(given), digest(token))
}

/**
 * Only requests addressed to this machine by its own name are served. A web page that
 * points a domain of its own at 127.0.0.1 (DNS rebinding) sends that domain here.
 */
fun hostAllowed(header: String?, port: Int): Boolean {
    val host = header?.lowercase()
    return host == "127.0.0.1:$port" || host == "localhost:$port"
}

/** The JSON object a request carries; none at all counts as an empty one. */
fun parseBody(text: String): RequestBody {
    if (text.isBlank()) return emptyMap()
    val value = try {
        Json.parse(text)
    } catch (invalid: Json.Invalid) {
        throw RequestProblem(400, "The request is not valid JSON: ${invalid.message}")
    }
    if (value !is Map<*, *>) throw RequestProblem(400, "The request must be a JSON object.")
    @Suppress("UNCHECKED_CAST")
    return value as RequestBody
}

/**
 * A path named in a request. Relative ones are refused: the IDE and brain may be in
 * different folders. On Windows a path that begins with a slash counts as absolute, as
 * it does for Node.
 */
fun absoluteFile(value: Any?, windows: Boolean): String {
    if (value is String && (File(value).isAbsolute || windows && (value.startsWith("/") || value.startsWith("\\")))) return value
    throw RequestProblem(400, "\"file\" must be an absolute path.")
}

/** The name brain gave a diff, or a new one. It becomes part of a name in the IDE, so only plain characters are allowed. */
fun diffIdFrom(body: RequestBody): String {
    if (!body.containsKey("id")) return UUID.randomUUID().toString()
    val value = body["id"]
    if (value !is String || !DIFF_ID.matches(value)) throw RequestProblem(400, "\"id\" may only contain letters, digits, \"-\" and \"_\".")
    return value
}

private val DIFF_ID = Regex("^[A-Za-z0-9_-]{1,64}$")

/** A line named in a request, counted from 1; null when none is named. */
fun lineNumber(value: Any?): Int? {
    if (value == null) return null
    val number = value as? Double
    if (number == null || number < 1 || number > Int.MAX_VALUE || number != Math.floor(number)) {
        throw RequestProblem(400, "\"line\" must be a line number, counted from 1.")
    }
    return number.toInt()
}

/** The path and the query of a request's address; null when it is none that can be read. */
class Target(val path: String, val query: Map<String, String>)

fun parseTarget(target: String): Target? {
    // "//x" names a host, not a path, as a URL reads it.
    if (!target.startsWith("/") || target.startsWith("//")) return null
    val path = target.substringBefore('?').substringBefore('#')
    val query = LinkedHashMap<String, String>()
    for (pair in target.substringAfter('?', "").substringBefore('#').split('&')) {
        if (pair.isEmpty()) continue
        // The first of two values with the same name counts, as URLSearchParams.get gives it.
        query.putIfAbsent(decode(pair.substringBefore('=')), decode(pair.substringAfter('=', "")))
    }
    return Target(path, query)
}

private fun decode(text: String): String =
    try {
        URLDecoder.decode(text, Charsets.UTF_8)
    } catch (broken: IllegalArgumentException) {
        text
    }

/** A number as JavaScript's `Number()` reads a text: blanks alone are 0, anything else that is no number is NaN. */
fun jsNumber(text: String): Double {
    val trimmed = text.trim()
    if (trimmed.isEmpty()) return 0.0
    return if (JS_NUMBER.matches(trimmed)) trimmed.toDouble() else Double.NaN
}

private val JS_NUMBER = Regex("[+-]?(Infinity|([0-9]+\\.?[0-9]*|\\.[0-9]+)([eE][+-]?[0-9]+)?)")
