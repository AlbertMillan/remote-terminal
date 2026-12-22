package com.clauderemote.app.sessions

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Test

/** The same examples as tests/terminal-input.test.ts. */
class TerminalInputTest {
    private val examples = Json.parseToJsonElement(
        javaClass.getResource("/terminal-input.json")!!.readText(),
    ).jsonObject

    @Test
    fun onlyAutomaticInputIsAutomatic() {
        for (kind in listOf("auto", "mouse", "typed")) {
            for (example in examples.getValue(kind).jsonArray) {
                val data = example.jsonPrimitive.content
                assertEquals("$kind $example", kind == "auto", TerminalInput.isAutomatic(data))
            }
        }
    }
}
