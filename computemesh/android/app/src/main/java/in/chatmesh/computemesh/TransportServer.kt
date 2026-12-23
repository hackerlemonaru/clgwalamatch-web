package `in`.chatmesh.computemesh

import android.content.Context
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

class ServiceState {
    val running = AtomicBoolean(false)
    val paused = AtomicBoolean(false)
    val draining = AtomicBoolean(false)
    val connected = AtomicBoolean(false)
    val messagesIn = AtomicLong(0)
    val messagesOut = AtomicLong(0)
    val authFailures = AtomicLong(0)
    val accepted = AtomicLong(0)
    val completed = AtomicLong(0)
    val failed = AtomicLong(0)
    val cancelled = AtomicLong(0)
    val staleIgnored = AtomicLong(0)
    val rejectedPressure = AtomicLong(0)

    @Volatile var peerNodeId: String? = null
    @Volatile var lastError: String? = null
    @Volatile var lastConnectedAt: Long? = null
    @Volatile var lastHeartbeatAt: Long? = null
    @Volatile var startedAt: Long = 0
    @Volatile var lastTelemetryJson: String? = null
    @Volatile var workerCount: Int = 2
    @Volatile var port: Int = 47800
    @Volatile var fatalServerError: String? = null

    fun snapshot(): JSONObject {
        val out = JSONObject()
        out.put("running", running.get())
        out.put("paused", paused.get())
        out.put("draining", draining.get())
        out.put("connected", connected.get())
        out.put("peerNodeId", peerNodeId ?: JSONObject.NULL)
        out.put("messagesIn", messagesIn.get())
        out.put("messagesOut", messagesOut.get())
        out.put("authFailures", authFailures.get())
        out.put("accepted", accepted.get())
        out.put("completed", completed.get())
        out.put("failed", failed.get())
        out.put("cancelled", cancelled.get())
        out.put("staleIgnored", staleIgnored.get())
        out.put("rejectedPressure", rejectedPressure.get())
        out.put("lastError", lastError ?: JSONObject.NULL)
        out.put("lastConnectedAt", lastConnectedAt ?: JSONObject.NULL)
        out.put("lastHeartbeatAt", lastHeartbeatAt ?: JSONObject.NULL)
        out.put("startedAt", startedAt)
        out.put("workerCount", workerCount)
        out.put("port", port)
        out.put("fatalServerError", fatalServerError ?: JSONObject.NULL)
        return out
    }
}

/**
 * Persistent authenticated TCP server on the phone. The daemon connects to the
 * phone over the private Wi-Fi/LAN (primary) or `adb forward` (development).
 * Android Open Accessory and direct USB networking were benchmarked as
 * fallback options; see docs/chatmesh/nova-computemesh-benchmark.md.
 */
class TransportServer(
    private val context: Context,
    private val authStore: AuthStore,
    private val store: TaskStore,
    private val executor: WorkloadExecutor,
    private val state: ServiceState,
    private val scope: CoroutineScope,
    private val onStateChanged: () -> Unit,
    private val phoneNodeId: String = "poco-m6-5g-01",
    private val port: Int = 47800
) {
    private val replayWindow = ReplayWindow()
    @Volatile private var serverSocket: ServerSocket? = null
    @Volatile private var activeSocket: Socket? = null
    @Volatile private var acceptJob: Job? = null
    private val recentTaskTokens = ConcurrentHashMap<String, String>()

    fun start() {
        if (acceptJob?.isActive == true) return
        acceptJob = scope.launch(Dispatchers.IO) {
            var backoffMs = 500L
            while (isActive && state.running.get()) {
                try {
                    val server = ServerSocket()
                    server.reuseAddress = true
                    server.bind(InetSocketAddress(port))
                    serverSocket = server
                    state.fatalServerError = null
                    backoffMs = 500L
                    onStateChanged()
                    while (isActive && state.running.get() && !server.isClosed) {
                        val client = server.accept()
                        client.tcpNoDelay = true
                        client.keepAlive = true
                        val previous = activeSocket
                        activeSocket = client
                        try {
                            previous?.close()
                        } catch (_: Exception) {
                            // ignore
                        }
                        launch(Dispatchers.IO) { handleConnection(client) }
                    }
                } catch (error: Exception) {
                    if (!state.running.get() || !isActive) break
                    state.lastError = "listener:${error.javaClass.simpleName}"
                    state.fatalServerError = state.lastError
                    onStateChanged()
                    delay(backoffMs)
                    backoffMs = (backoffMs * 2).coerceAtMost(5000L)
                } finally {
                    try {
                        serverSocket?.close()
                    } catch (_: Exception) {
                        // ignore
                    }
                    serverSocket = null
                }
            }
        }
    }

    fun disconnectActive(reason: String) {
        state.lastError = reason
        try {
            activeSocket?.close()
        } catch (_: Exception) {
            // ignore
        }
        onStateChanged()
    }

    fun stop() {
        try {
            serverSocket?.close()
        } catch (_: Exception) {
            // ignore
        }
        serverSocket = null
        try {
            activeSocket?.close()
        } catch (_: Exception) {
            // ignore
        }
        activeSocket = null
        acceptJob?.cancel()
        acceptJob = null
        state.connected.set(false)
        state.peerNodeId = null
    }

    private fun appState(): String {
        if (!state.running.get()) return "stopped"
        if (state.paused.get()) return "paused"
        if (state.draining.get()) return "draining"
        val pressure = pressureReason()
        return when {
            pressure == "thermal" -> "paused_thermal"
            pressure == "memory" -> "paused_memory"
            pressure == "storage" -> "paused_storage"
            else -> "active"
        }
    }

    private fun pressureReason(): String? {
        val t = Telemetry.collect(context, "active", state.workerCount, store.activeCount(), executor.recoveryBytes())
        val temp = if (t.isNull("batteryTempC")) null else t.optDouble("batteryTempC")
        val thermal = if (t.isNull("thermalStatus")) null else t.optInt("thermalStatus")
        val mem = if (t.isNull("availableMemMiB")) null else t.optDouble("availableMemMiB")
        val storage = if (t.isNull("freeStorageMiB")) null else t.optDouble("freeStorageMiB")
        return when {
            temp != null && temp >= 43.0 -> "thermal"
            thermal != null && thermal >= 3 -> "thermal"
            mem != null && mem < 200.0 -> "memory"
            storage != null && storage < 512.0 -> "storage"
            else -> null
        }
    }

    private fun heartbeatPayload(): JSONObject {
        val telemetry = Telemetry.collect(
            context, appState(), state.workerCount, store.activeCount(), executor.recoveryBytes()
        )
        state.lastTelemetryJson = telemetry.toString()
        state.lastHeartbeatAt = System.currentTimeMillis()
        return JSONObject()
            .put("protocolVersion", Protocol.VERSION)
            .put("telemetry", telemetry)
            .put("rttMs", JSONObject.NULL)
    }

    private suspend fun handleConnection(client: Socket) {
        val input = LineReader(BufferedInputStream(client.getInputStream()))
        val output = BufferedOutputStream(client.getOutputStream())
        val outputLock = Any()
        var peer: String? = null
        var heartbeatJob: Job? = null

        fun closeQuietly() {
            try {
                client.close()
            } catch (_: Exception) {
                // ignore
            }
        }

        fun send(type: String, payload: JSONObject): Boolean {
            val token = authStore.getToken()
            if (token == null) {
                state.lastError = "no_pairing_token"
                return false
            }
            return try {
                val envelope = Protocol.createEnvelope(type, phoneNodeId, payload, token)
                synchronized(outputLock) {
                    output.write(envelope.toString().toByteArray(Charsets.UTF_8))
                    output.write('\n'.code)
                    output.flush()
                }
                state.messagesOut.incrementAndGet()
                true
            } catch (error: Exception) {
                state.lastError = "send:${error.javaClass.simpleName}"
                closeQuietly()
                false
            }
        }

        val listener = object : ExecutionListener {
            override fun onProgress(taskId: String, fencingToken: String) {
                store.extendLease(taskId, fencingToken, System.currentTimeMillis() + 15_000, System.currentTimeMillis())
                send("task_progress", JSONObject().put("taskId", taskId).put("fencingToken", fencingToken).put("phase", "started"))
            }

            override fun onResult(taskId: String, fencingToken: String, result: JSONObject) {
                val now = System.currentTimeMillis()
                if (store.complete(taskId, fencingToken, result.toString(), now)) {
                    state.completed.incrementAndGet()
                    recentTaskTokens.remove(taskId)
                    send("task_result", JSONObject().put("taskId", taskId).put("fencingToken", fencingToken).put("result", result))
                    onStateChanged()
                } else {
                    state.staleIgnored.incrementAndGet()
                }
            }

            override fun onError(taskId: String, fencingToken: String, error: String) {
                val now = System.currentTimeMillis()
                if (store.fail(taskId, fencingToken, error, now)) {
                    state.failed.incrementAndGet()
                    recentTaskTokens.remove(taskId)
                    send("task_error", JSONObject().put("taskId", taskId).put("fencingToken", fencingToken).put("error", error))
                    onStateChanged()
                } else {
                    state.staleIgnored.incrementAndGet()
                }
            }
        }

        try {
            client.soTimeout = 20_000
            heartbeatJob = scope.launch(Dispatchers.IO) {
                while (isActive && state.running.get() && !client.isClosed) {
                    val ok = send("heartbeat", heartbeatPayload())
                    onStateChanged()
                    if (!ok) break
                    delay(2_000)
                }
            }
            while (state.running.get() && !client.isClosed) {
                val line = try {
                    input.readLine(8 * 1024 * 1024)
                } catch (_: SocketTimeoutException) {
                    state.lastError = "heartbeat_timeout"
                    break
                } ?: break
                if (line.isBlank()) continue
                val envelope = try {
                    JSONObject(line)
                } catch (_: Exception) {
                    state.lastError = "invalid_json"
                    break
                }
                val token = authStore.getToken()
                if (token == null) {
                    state.authFailures.incrementAndGet()
                    state.lastError = "no_pairing_token"
                    break
                }
                val verified = Protocol.verifyEnvelope(envelope, token, System.currentTimeMillis(), replayWindow)
                if (!verified.ok) {
                    state.authFailures.incrementAndGet()
                    state.lastError = "auth:${verified.reason}"
                    break
                }
                state.messagesIn.incrementAndGet()
                val sender = envelope.optString("nodeId", "")
                if (sender.isEmpty() || sender.length > 64) {
                    state.lastError = "invalid_peer"
                    break
                }
                if (peer == null) {
                    peer = sender
                    state.peerNodeId = sender
                } else if (peer != sender) {
                    state.lastError = "peer_changed"
                    break
                }
                val type = envelope.optString("type", "")
                val payload = verified.payload ?: JSONObject()
                when (type) {
                    "hello" -> {
                        state.connected.set(true)
                        state.lastConnectedAt = System.currentTimeMillis()
                        state.lastHeartbeatAt = state.lastConnectedAt
                        state.lastError = null
                        val telemetry = Telemetry.collect(
                            context, appState(), state.workerCount, store.activeCount(), executor.recoveryBytes()
                        )
                        state.lastTelemetryJson = telemetry.toString()
                        send(
                            "hello_ack",
                            JSONObject()
                                .put("protocolVersion", Protocol.VERSION)
                                .put("phoneNodeId", phoneNodeId)
                                .put("model", android.os.Build.MODEL)
                                .put("device", android.os.Build.DEVICE)
                                .put("androidSdk", android.os.Build.VERSION.SDK_INT)
                                .put("workloads", JSONArray(Protocol.WORKLOADS))
                                .put("maxWorkers", state.workerCount)
                                .put("memoryBudgetMiB", 320)
                                .put("recoveryStorageMiB", 250)
                                .put("telemetry", telemetry)
                        )
                        onStateChanged()
                    }
                    "ping" -> {
                        send("pong", JSONObject().put("at", payload.optLong("at", 0L)))
                    }
                    "task_offer" -> handleTaskOffer(payload, peer, listener, ::send)
                    "task_cancel" -> {
                        val taskId = payload.optString("taskId", "")
                        val token = payload.optString("fencingToken", "")
                        if (taskId.isNotEmpty()) {
                            executor.cancel(taskId)
                            store.cancel(taskId, token.takeIf { it.isNotEmpty() }, System.currentTimeMillis())
                            state.cancelled.incrementAndGet()
                            onStateChanged()
                        }
                    }
                    "pause" -> {
                        state.paused.set(true)
                        onStateChanged()
                    }
                    "resume" -> {
                        state.paused.set(false)
                        onStateChanged()
                    }
                    "drain" -> {
                        state.draining.set(true)
                        onStateChanged()
                    }
                    "ack", "pong", "error", "heartbeat" -> { /* accepted */ }
                    else -> { /* unknown types ignored for forward compatibility */ }
                }
            }
        } catch (error: Exception) {
            state.lastError = "connection:${error.javaClass.simpleName}"
        } finally {
            heartbeatJob?.cancel()
            closeQuietly()
            if (activeSocket === client) {
                activeSocket = null
                state.connected.set(false)
                state.peerNodeId = null
                executor.cancelAll("transport_disconnected")
                onStateChanged()
            }
        }
    }

    private fun handleTaskOffer(
        payload: JSONObject,
        peer: String?,
        listener: ExecutionListener,
        send: (String, JSONObject) -> Boolean
    ) {
        val taskId = payload.optString("taskId", "")
        val fencingToken = payload.optString("fencingToken", "")
        val now = System.currentTimeMillis()
        fun reject(error: String) {
            send(
                "task_error",
                JSONObject().put("taskId", taskId).put("fencingToken", fencingToken).put("error", error)
            )
        }
        val validation = Protocol.validateTaskOffer(payload)
        if (validation != null) {
            reject("invalid_offer:$validation")
            return
        }
        val workload = payload.optString("workload")
        val inner = payload.optJSONObject("payload")!!
        val attempt = payload.optInt("attempt", 1)
        val deadlineAt = payload.optLong("deadlineAt", 0L)
        val leaseUntil = payload.optLong("leaseUntil", 0L)
        if (deadlineAt <= now) {
            reject("deadline_exceeded")
            state.failed.incrementAndGet()
            return
        }
        if (leaseUntil <= now) {
            reject("lease_already_expired")
            return
        }
        if (state.paused.get()) {
            reject("phone_paused")
            return
        }
        if (state.draining.get()) {
            reject("phone_draining")
            return
        }
        val pressure = pressureReason()
        if (pressure != null) {
            state.rejectedPressure.incrementAndGet()
            reject("phone_pressure:$pressure")
            return
        }
        val existing = store.getTask(taskId)
        if (existing != null && existing.fencingToken == fencingToken) {
            if (existing.status == "completed" && existing.result != null) {
                val stored = try { JSONObject(existing.result) } catch (_: Exception) { null }
                // B102: private/backup results are redacted at rest, so they
                // cannot be replayed safely. Fall through and re-execute with
                // the fresh authenticated offer payload instead of sending a
                // partial/redacted result as if it were complete.
                if (stored != null && !stored.optBoolean("resultRedacted", false)) {
                    try {
                        send(
                            "task_result",
                            JSONObject().put("taskId", taskId).put("fencingToken", fencingToken)
                                .put("result", stored)
                        )
                    } catch (_: Exception) {
                        // result remains durable for the next retry/duplicate offer
                    }
                    return
                }
            }
            if (existing.status == "offered" || existing.status == "executing") return
        }
        // New attempt/fencing token replaces any older executor job for this task.
        executor.cancel(taskId)
        store.recordOffer(taskId, workload, inner.toString(), attempt, leaseUntil, deadlineAt, fencingToken, now)
        recentTaskTokens[taskId] = fencingToken
        send("task_accept", JSONObject().put("taskId", taskId).put("fencingToken", fencingToken))
        state.accepted.incrementAndGet()
        executor.submit(taskId, workload, inner, fencingToken, deadlineAt, leaseUntil, listener)
        onStateChanged()
    }

    private class LineReader(private val input: InputStream, private val bufferSize: Int = 8192) {
        private val buffer = ByteArray(bufferSize)
        private var pos = 0
        private var length = 0

        fun readLine(maxBytes: Int): String? {
            val out = ByteArrayOutputStream()
            while (true) {
                if (pos >= length) {
                    length = input.read(buffer)
                    pos = 0
                    if (length <= 0) {
                        return if (out.size() == 0) null else out.toString("UTF-8")
                    }
                }
                var i = pos
                while (i < length && buffer[i] != '\n'.code.toByte()) i++
                val chunk = i - pos
                if (chunk > 0) {
                    if (out.size() + chunk > maxBytes) throw IOException("framing_overflow")
                    out.write(buffer, pos, chunk)
                }
                if (i < length && buffer[i] == '\n'.code.toByte()) {
                    pos = i + 1
                    return out.toString("UTF-8").trimEnd('\r')
                }
                pos = length
            }
        }
    }
}
