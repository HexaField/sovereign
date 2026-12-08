package com.sovereign.voicenode

import org.junit.Assert.assertEquals
import org.junit.Test

class ReportOutboxTest {
    private val sent = mutableListOf<String>()
    private val outbox = ReportOutbox()

    private fun connection(name: String, isUp: () -> Boolean = { true }): (String) -> Boolean = { message ->
        val up = isUp()
        if (up) sent.add("$name:$message")
        up
    }

    @Test
    fun sendsAtOnceWhileConnected() {
        outbox.connected(connection("one"))
        outbox.post("a")
        outbox.post("b")
        assertEquals(listOf("one:a", "one:b"), sent)
    }

    @Test
    fun keepsReportsUntilThereIsAConnectionThenSendsThemInOrder() {
        outbox.post("a")
        outbox.post("b")
        assertEquals(emptyList<String>(), sent)
        outbox.connected(connection("one"))
        assertEquals(listOf("one:a", "one:b"), sent)
    }

    @Test
    fun keepsWhatADeadConnectionRefusedForTheNextOne() {
        var up = true
        outbox.connected(connection("one") { up })
        outbox.post("a")
        up = false
        outbox.post("b")
        outbox.post("c")
        outbox.connected(connection("two"))
        assertEquals(listOf("one:a", "two:b", "two:c"), sent)
    }

    @Test
    fun holdsReportsAfterADisconnect() {
        outbox.connected(connection("one"))
        outbox.disconnected()
        outbox.post("a")
        assertEquals(emptyList<String>(), sent)
        outbox.connected(connection("two"))
        assertEquals(listOf("two:a"), sent)
    }
}
