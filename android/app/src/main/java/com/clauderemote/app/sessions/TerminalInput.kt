package com.clauderemote.app.sessions

/**
 * The web client's and server's `shared/terminal-input.ts`, in Kotlin: whether a chunk of
 * terminal input is anything a person did. The emulator answers the program's queries through
 * the same channel as typing. tests/fixtures/protocol/terminal-input.json holds both to the
 * same answers.
 */
object TerminalInput {
    private const val ST = """\x1b\\"""

    private val reply = Regex(
        """\x1b(?:\[(?:[IO]|[?>]?[\d;]*[cnRt]|\??[\d;]*\${'$'}y)""" +
            """|\](?:\d+;){1,2}rgb:[\da-fA-F/]+(?:$ST|\x07)""" +
            """|\][lL][^\x1b\x07]*(?:$ST|\x07)""" +
            """|P[^\x1b]*$ST)""",
    )

    private val mouse = Regex("""\x1b\[(?:<(\d+);\d+;\d+[Mm]|M([\s\S])[\s\S]{2})""")

    /** Set in a mouse report's button code when the pointer moved rather than clicked or scrolled. */
    private const val MOTION = 32

    /** Only replies, focus and mouse motion: nobody did anything. */
    fun isAutomatic(data: String): Boolean {
        var at = 0
        while (at < data.length) {
            val answer = reply.matchAt(data, at)
            if (answer != null) {
                at = answer.range.last + 1
                continue
            }
            val report = mouse.matchAt(data, at) ?: return false
            val button = report.groups[1]?.value?.toIntOrNull() ?: report.groups[2]?.value?.let { it[0].code - 32 } ?: return false
            if (button and MOTION == 0) return false
            at = report.range.last + 1
        }
        return data.isNotEmpty()
    }
}
