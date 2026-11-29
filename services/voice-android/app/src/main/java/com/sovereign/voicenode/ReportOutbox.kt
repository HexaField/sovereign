package com.sovereign.voicenode

/**
 * The play reports on their way to the server, in order. A report that cannot be sent (no
 * connection, or the connection refused it) waits for the next connection: the server
 * paces speech by these reports.
 */
class ReportOutbox {
    private val pending = ArrayDeque<String>()
    private var send: ((String) -> Boolean)? = null

    /** Use this connection from now on. [send] returns false when it did not take the message. */
    @Synchronized
    fun connected(send: (String) -> Boolean) {
        this.send = send
        flush()
    }

    @Synchronized
    fun disconnected() {
        send = null
    }

    @Synchronized
    fun post(message: String) {
        pending.addLast(message)
        flush()
    }

    private fun flush() {
        val connection = send ?: return
        while (pending.isNotEmpty() && connection(pending.first())) pending.removeFirst()
    }
}
