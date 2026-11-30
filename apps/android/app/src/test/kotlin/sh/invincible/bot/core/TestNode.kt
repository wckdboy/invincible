package sh.invincible.bot.core

import java.io.Closeable
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.util.Collections
import kotlin.concurrent.thread

/** A request as a test's node took it, whole. */
internal class Taken(val method: String, val path: String, val headers: Map<String, String>, val body: String) {
    val json: Json get() = Json.parse(body)
}

/**
 * A test's node, on the address its client dials (127.0.0.1): each request read to its end, then answered by the next of
 * [answers] (the last again for any more), which writes what it answers with, or nothing: its connection is then closed.
 */
internal class TestNode(private vararg val answers: (OutputStream) -> Unit) : Closeable {
    private val server = ServerSocket(0, 50, InetAddress.getLoopbackAddress())
    val taken: MutableList<Taken> = Collections.synchronizedList(mutableListOf())
    val origin = "http://127.0.0.1:${server.localPort}"

    init {
        thread(isDaemon = true) {
            runCatching {
                while (true) {
                    val socket = server.accept()
                    thread(isDaemon = true) {
                        runCatching {
                            socket.use {
                                val asked = read(it.getInputStream()) ?: return@use
                                val n = synchronized(taken) { taken += asked; taken.size }
                                answers[minOf(n, answers.size) - 1](it.getOutputStream())
                            }
                        }
                    }
                }
            }
        }
    }

    private fun read(input: InputStream): Taken? {
        val head = StringBuilder()
        while (!head.endsWith("\r\n\r\n")) head.append(input.read().takeIf { it >= 0 }?.toChar() ?: return null)
        val lines = head.trimEnd().lines()
        val headers = lines.drop(1).associate { it.substringBefore(":").trim().lowercase() to it.substringAfter(":").trim() }
        val body = input.readNBytes(headers["content-length"]?.toInt() ?: 0)
        val (method, path) = lines[0].split(" ")
        return Taken(method, path, headers, String(body, Charsets.UTF_8))
    }

    override fun close() = server.close()

    companion object {
        fun answer(status: String, body: String, type: String = "application/json"): (OutputStream) -> Unit = { out ->
            val bytes = body.toByteArray(Charsets.UTF_8)
            out.write("HTTP/1.1 $status\r\ncontent-type: $type\r\ncontent-length: ${bytes.size}\r\nconnection: close\r\n\r\n".toByteArray())
            out.write(bytes)
            out.flush()
        }

        /** Nothing: the request was taken whole, and its answer is lost. */
        val lost: (OutputStream) -> Unit = {}

        /** Some server-sent events, and the stream's end. */
        fun events(vararg events: String): (OutputStream) -> Unit = { out ->
            out.write("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\n".toByteArray())
            for (event in events) out.write("data: $event\n\n".toByteArray(Charsets.UTF_8))
            out.flush()
        }
    }
}
