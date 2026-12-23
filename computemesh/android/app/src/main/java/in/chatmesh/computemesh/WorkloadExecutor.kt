package `in`.chatmesh.computemesh

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import java.util.zip.GZIPInputStream
import java.util.zip.GZIPOutputStream
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import kotlin.coroutines.coroutineContext
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

interface ExecutionListener {
    fun onProgress(taskId: String, fencingToken: String)
    fun onResult(taskId: String, fencingToken: String, result: JSONObject)
    fun onError(taskId: String, fencingToken: String, error: String)
}

/**
 * Bounded coroutine workers (1-2 initially) executing stateless, idempotent
 * auxiliary workloads. No arbitrary shell, no DB driver, no provider-wide
 * credentials. Memory and recovery storage are bounded.
 */
class WorkloadExecutor(
    context: Context,
    private val store: TaskStore,
    private val maxWorkers: Int = 2,
    private val recoveryQuotaMiB: Int = 250
) {
    private val appContext = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val semaphore = Semaphore(max(1, min(2, maxWorkers)))
    private val jobs = ConcurrentHashMap<String, Job>()
    private val tasksByToken = ConcurrentHashMap<String, String>()
    private val cancelledTokens = ConcurrentHashMap<String, String>()
    private val recoveryDir = File(appContext.filesDir, "recovery").apply { mkdirs() }
    private val random = SecureRandom()
    private val presence = object : LinkedHashMap<String, Long>(64, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Long>?): Boolean = size > 500
    }

    val recoveryQuotaBytes: Long get() = recoveryQuotaMiB.toLong() * 1024L * 1024L

    fun recoveryBytes(): Long = try {
        recoveryDir.listFiles()?.filter { it.isFile && it.name.endsWith(".cwm.enc") }?.sumOf { it.length() } ?: 0L
    } catch (_: Exception) {
        0L
    }

    fun pruneRecovery(now: Long = System.currentTimeMillis()) {
        try {
            val files = recoveryDir.listFiles()?.filter { it.isFile && it.name.endsWith(".cwm.enc") } ?: return
            files.filter { now - it.lastModified() > 7L * 24 * 60 * 60 * 1000 }.forEach { it.delete() }
            var total = files.sumOf { it.length() }
            if (total > recoveryQuotaBytes) {
                files.sortedBy { it.lastModified() }.forEach { file ->
                    if (total > recoveryQuotaBytes) {
                        val length = file.length()
                        if (file.delete()) total -= length
                    }
                }
            }
        } catch (_: Exception) {
            // best effort; never fail service start
        }
    }

    fun submit(
        taskId: String,
        workload: String,
        payload: JSONObject,
        fencingToken: String,
        deadlineAt: Long,
        leaseUntil: Long,
        listener: ExecutionListener
    ) {
        val tokenKey = "$taskId|$fencingToken"
        // Claim the token before launching so a cancellation that lands first is respected.
        tasksByToken[tokenKey] = taskId
        val job = scope.launch(start = CoroutineStart.LAZY) {
            semaphore.withPermit {
                if (cancelledTokens.remove(tokenKey) != null) return@withPermit
                if (!store.markExecuting(taskId, fencingToken, System.currentTimeMillis())) return@withPermit
                listener.onProgress(taskId, fencingToken)
                try {
                    val result = withContext(Dispatchers.Default) {
                        executeBlocking(workload, payload, taskId, fencingToken, deadlineAt)
                    }
                    ensureActive()
                    if (cancelledTokens.containsKey(tokenKey)) return@withPermit
                    listener.onResult(taskId, fencingToken, result)
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (error: WorkloadFailure) {
                    if (!cancelledTokens.containsKey(tokenKey)) listener.onError(taskId, fencingToken, error.message ?: "workload_failed")
                } catch (error: Exception) {
                    if (!cancelledTokens.containsKey(tokenKey)) {
                        listener.onError(taskId, fencingToken, "workload_exception:${error.javaClass.simpleName}")
                    }
                }
            }
        }
        val previous = jobs.put(taskId, job)
        if (previous != null && previous !== job) previous.cancel()
        job.invokeOnCompletion {
            jobs.remove(taskId, job)
            tasksByToken.remove(tokenKey)
            cancelledTokens.remove(tokenKey)
        }
        job.start()
    }

    fun cancel(taskId: String) {
        val job = jobs.remove(taskId)
        job?.cancel()
        // Mark all active tokens for this task cancelled so a racing worker cannot report a stale result.
        val keys = tasksByToken.keys.filter { it.startsWith("$taskId|") }
        keys.forEach { key ->
            cancelledTokens[key] = taskId
            tasksByToken.remove(key)
        }
    }

    fun cancelAll(reason: String) {
        jobs.keys.forEach { cancel(it) }
        jobs.clear()
        tasksByToken.clear()
        store.interruptAll(System.currentTimeMillis(), reason)
    }

    fun shutdown() {
        cancelAll("service_shutdown")
        scope.cancel()
    }

    private fun checkLive(taskId: String, token: String, deadlineAt: Long) {
        if (cancelledTokens.containsKey("$taskId|$token")) throw WorkloadFailure("cancelled")
        if (System.currentTimeMillis() > deadlineAt) throw WorkloadFailure("deadline_exceeded")
    }

    private fun executeBlocking(
        workload: String,
        payload: JSONObject,
        taskId: String,
        token: String,
        deadlineAt: Long
    ): JSONObject {
        val validation = Protocol.validateWorkloadPayload(workload, payload)
        if (validation != null) throw WorkloadFailure(validation)
        checkLive(taskId, token, deadlineAt)
        val result = when (workload) {
            "realtime-hint" -> realtimeHint(payload)
            "outbox-batch" -> outboxBatch(payload, taskId, token, deadlineAt)
            "presence-typing" -> presenceTyping(payload)
            "backup-checksum" -> backupChecksum(payload)
            "backup-compress" -> backupCompress(payload)
            "backup-encrypt" -> backupEncrypt(payload)
            "backup-store" -> backupStore(payload)
            "image-process" -> imageProcess(payload, taskId, token, deadlineAt)
            "provider-health" -> providerHealth(payload)
            "quota-math" -> quotaMath(payload)
            else -> throw WorkloadFailure("workload_not_allowed")
        }
        checkLive(taskId, token, deadlineAt)
        return result
    }

    private fun decodeBase64(value: String, maxBytes: Int): ByteArray {
        val bytes = try {
            Base64.getDecoder().decode(value)
        } catch (_: IllegalArgumentException) {
            throw WorkloadFailure("invalid_base64")
        }
        if (bytes.size > maxBytes) throw WorkloadFailure("payload_too_large")
        return bytes
    }

    private fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    private fun containsContentKey(value: Any?): Boolean = when (value) {
        is JSONObject -> value.keys().asSequence().any { key ->
            key == "body" || key == "text" || key == "content" || containsContentKey(value.opt(key))
        }
        is JSONArray -> (0 until value.length()).any { containsContentKey(value.opt(it)) }
        else -> false
    }

    private fun realtimeHint(payload: JSONObject): JSONObject {
        val hint = payload.optJSONObject("hint") ?: throw WorkloadFailure("hint_required")
        if (containsContentKey(hint)) throw WorkloadFailure("hint_must_be_content_free")
        val digest = sha256Hex(Protocol.canonicalJson(hint).toByteArray(Charsets.UTF_8)).take(24)
        return JSONObject()
            .put("ok", true)
            .put("kind", "hint")
            .put("hintDigest", digest)
            .put("contentFree", true)
            .put("accepted", true)
    }

    private fun outboxBatch(payload: JSONObject, taskId: String, token: String, deadlineAt: Long): JSONObject {
        val events = payload.optJSONArray("events") ?: throw WorkloadFailure("events_required")
        if (events.length() > 200) throw WorkloadFailure("too_many_events")
        val hints = JSONArray()
        val seen = HashSet<String>()
        var duplicates = 0
        for (i in 0 until events.length()) {
            if (i % 25 == 0) checkLive(taskId, token, deadlineAt)
            val event = events.optJSONObject(i) ?: continue
            if (containsContentKey(event)) throw WorkloadFailure("events_must_be_content_free")
            val conversationId = event.optString("conversationId", "").take(80)
            val clientId = event.optString("clientId", event.optString("id", "")).take(120)
            val key = if (conversationId.isNotEmpty() && clientId.isNotEmpty()) "$conversationId|$clientId" else "event|$i|${event.optLong("sequence", 0)}"
            if (!seen.add(key)) {
                duplicates++
                continue
            }
            hints.put(
                JSONObject()
                    .put("conversationId", conversationId)
                    .put("clientId", clientId)
                    .put("sequence", event.optLong("sequence", 0))
                    .put("kind", event.optString("kind", "message").take(24))
            )
        }
        return JSONObject()
            .put("ok", true)
            .put("acceptedCount", hints.length())
            .put("dedupedCount", duplicates)
            .put("hints", hints)
    }

    private fun presenceTyping(payload: JSONObject): JSONObject {
        val key = payload.optString("key", payload.optString("conversationId", "")).take(96)
        if (key.isEmpty()) throw WorkloadFailure("presence_key_required")
        val ttlMs = payload.optLong("ttlMs", 5000L).coerceIn(1000L, 30_000L)
        val now = System.currentTimeMillis()
        synchronized(presence) {
            val current = presence[key]
            if (current != null && current > now && now - (current - ttlMs) < 500L) {
                return JSONObject().put("ok", true).put("accepted", false).put("reason", "rate_limited").put("expiresAt", current)
            }
            val expiresAt = now + ttlMs
            presence[key] = expiresAt
        }
        return JSONObject().put("ok", true).put("accepted", true).put("expiresAt", now + ttlMs).put("ttlMs", ttlMs)
    }

    private fun backupChecksum(payload: JSONObject): JSONObject {
        val bytes = decodeBase64(payload.getString("dataBase64"), 2 * 1024 * 1024)
        return JSONObject().put("ok", true).put("sha256", sha256Hex(bytes)).put("bytes", bytes.size)
    }

    private fun backupCompress(payload: JSONObject): JSONObject {
        val bytes = decodeBase64(payload.getString("dataBase64"), 2 * 1024 * 1024)
        val out = ByteArrayOutputStream()
        GZIPOutputStream(out).use { it.write(bytes) }
        val compressed = out.toByteArray()
        if (compressed.size > 3 * 1024 * 1024) throw WorkloadFailure("compressed_too_large")
        return JSONObject()
            .put("ok", true)
            .put("dataBase64", Base64.getEncoder().encodeToString(compressed))
            .put("sha256", sha256Hex(compressed))
            .put("originalBytes", bytes.size)
            .put("compressedBytes", compressed.size)
    }

    private fun backupEncrypt(payload: JSONObject): JSONObject {
        val data = decodeBase64(payload.getString("dataBase64"), 2 * 1024 * 1024)
        val key = decodeBase64(payload.getString("keyBase64"), 32)
        if (key.size != 32) {
            key.fill(0)
            throw WorkloadFailure("key_must_be_32_bytes")
        }
        try {
            val iv = ByteArray(12).also { random.nextBytes(it) }
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, iv))
            val encrypted = cipher.doFinal(data)
            val encoder = Base64.getEncoder()
            return JSONObject()
                .put("ok", true)
                .put("ivBase64", encoder.encodeToString(iv))
                .put("dataBase64", encoder.encodeToString(encrypted))
                .put("sha256", sha256Hex(encrypted))
                .put("cipher", "AES-256-GCM")
        } finally {
            key.fill(0)
        }
    }

    private fun backupStore(payload: JSONObject): JSONObject {
        val bytes = decodeBase64(payload.getString("dataBase64"), 4 * 1024 * 1024)
        if (bytes.isEmpty()) throw WorkloadFailure("empty_artifact")
        val digest = sha256Hex(bytes)
        val target = File(recoveryDir, "$digest.cwm.enc")
        if (target.exists() && target.length() == bytes.size.toLong()) {
            return JSONObject().put("ok", true).put("artifactId", digest).put("sha256", digest)
                .put("bytes", bytes.size).put("storageBytes", recoveryBytes()).put("reused", true)
        }
        if (bytes.size > recoveryQuotaBytes) throw WorkloadFailure("storage_quota_exceeded")
        synchronized(this) {
            var total = recoveryBytes()
            if (total + bytes.size > recoveryQuotaBytes) {
                val files = recoveryDir.listFiles()
                    ?.filter { it.isFile && it.name.endsWith(".cwm.enc") && it.absolutePath != target.absolutePath }
                    ?.sortedBy { it.lastModified() } ?: emptyList()
                for (file in files) {
                    if (total + bytes.size <= recoveryQuotaBytes) break
                    val length = file.length()
                    if (file.delete()) total -= length
                }
            }
            if (total + bytes.size > recoveryQuotaBytes) throw WorkloadFailure("storage_quota_exceeded")
            val temp = File(recoveryDir, ".$digest.tmp")
            temp.writeBytes(bytes)
            if (!temp.renameTo(target)) {
                temp.delete()
                throw WorkloadFailure("artifact_write_failed")
            }
        }
        return JSONObject().put("ok", true).put("artifactId", digest).put("sha256", digest)
            .put("bytes", bytes.size).put("storageBytes", recoveryBytes()).put("reused", false)
    }

    private fun imageProcess(payload: JSONObject, taskId: String, token: String, deadlineAt: Long): JSONObject {
        val bytes = decodeBase64(payload.getString("dataBase64"), 4 * 1024 * 1024)
        checkLive(taskId, token, deadlineAt)
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) throw WorkloadFailure("invalid_image")
        val maxDim = payload.optInt("maxDimension", 512).coerceIn(64, 1024)
        var sample = 1
        while (bounds.outWidth / (sample * 2) >= maxDim && bounds.outHeight / (sample * 2) >= maxDim) sample *= 2
        checkLive(taskId, token, deadlineAt)
        val decoded = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample })
            ?: throw WorkloadFailure("invalid_image")
        val scale = min(1.0, maxDim.toDouble() / max(decoded.width, decoded.height))
        val width = max(1, (decoded.width * scale).roundToInt())
        val height = max(1, (decoded.height * scale).roundToInt())
        val scaled = if (width == decoded.width && height == decoded.height) decoded else Bitmap.createScaledBitmap(decoded, width, height, true)
        checkLive(taskId, token, deadlineAt)
        val out = ByteArrayOutputStream()
        val quality = payload.optInt("quality", 80).coerceIn(40, 95)
        if (!scaled.compress(Bitmap.CompressFormat.JPEG, quality, out)) {
            if (scaled !== decoded) scaled.recycle()
            decoded.recycle()
            throw WorkloadFailure("image_encode_failed")
        }
        if (scaled !== decoded) scaled.recycle()
        decoded.recycle()
        val processed = out.toByteArray()
        if (processed.size > 1024 * 1024) throw WorkloadFailure("processed_image_too_large")
        return JSONObject()
            .put("ok", true)
            .put("dataBase64", Base64.getEncoder().encodeToString(processed))
            .put("sha256", sha256Hex(processed))
            .put("width", width)
            .put("height", height)
            .put("bytes", processed.size)
    }

    private fun providerHealth(payload: JSONObject): JSONObject {
        val samples = payload.optJSONArray("samples") ?: JSONArray()
        if (samples.length() > 100) throw WorkloadFailure("too_many_samples")
        val latencies = ArrayList<Double>()
        var errors = 0
        var total = 0
        for (i in 0 until samples.length()) {
            val sample = samples.optJSONObject(i) ?: continue
            total++
            if (!sample.optBoolean("ok", false)) errors++
            val latency = sample.optDouble("latencyMs", Double.NaN)
            if (latency.isFinite() && latency >= 0) latencies.add(latency)
        }
        val sorted = latencies.sorted()
        val p95 = if (sorted.isEmpty()) null else sorted[min(sorted.size - 1, (0.95 * (sorted.size - 1)).roundToInt())]
        val avg = if (sorted.isEmpty()) null else sorted.average()
        val errorRate = if (total == 0) 0.0 else errors.toDouble() / total
        val status = when {
            total == 0 -> "unknown"
            errorRate <= 0.05 && (p95 ?: 0.0) <= 1500.0 -> "healthy"
            errorRate <= 0.20 && (p95 ?: 0.0) <= 4000.0 -> "degraded"
            else -> "unhealthy"
        }
        return JSONObject()
            .put("ok", true)
            .put("healthStatus", status)
            .put("samples", total)
            .put("errors", errors)
            .put("errorRate", Math.round(errorRate * 10000.0) / 10000.0)
            .put("avgLatencyMs", avg?.let { Math.round(it * 10.0) / 10.0 } ?: JSONObject.NULL)
            .put("p95LatencyMs", p95?.let { Math.round(it * 10.0) / 10.0 } ?: JSONObject.NULL)
    }

    private fun quotaMath(payload: JSONObject): JSONObject {
        val rows = payload.optJSONArray("rows") ?: JSONArray()
        if (rows.length() > 100) throw WorkloadFailure("too_many_rows")
        val out = JSONArray()
        for (i in 0 until rows.length()) {
            val row = rows.optJSONObject(i) ?: continue
            val dimension = row.optString("dimension", "unknown").take(64)
            val limit = row.optDouble("limit", Double.NaN)
            if (!limit.isFinite() || limit <= 0) {
                out.put(JSONObject().put("dimension", dimension).put("unknown", true).put("level", "unknown"))
                continue
            }
            val reserved = row.optDouble("reserved", 0.0).let { if (it.isFinite() && it >= 0) it else 0.0 }
            if (!row.has("used") || row.isNull("used")) {
                out.put(
                    JSONObject().put("dimension", dimension).put("limit", limit).put("used", JSONObject.NULL)
                        .put("reserved", reserved).put("usableRemaining", JSONObject.NULL)
                        .put("usageRatio", JSONObject.NULL).put("unknown", true).put("level", "unknown")
                )
                continue
            }
            val used = row.optDouble("used", Double.NaN).let { if (it.isFinite() && it >= 0) it else 0.0 }
            val committed = used + reserved
            val ratio = committed / limit
            val remaining = max(0.0, limit - committed)
            val level = when {
                ratio >= 1.0 -> "stop"
                ratio >= 0.95 -> "drain"
                ratio >= 0.80 -> "decline"
                ratio >= 0.60 -> "warn"
                else -> "allow"
            }
            out.put(
                JSONObject().put("dimension", dimension).put("limit", limit).put("used", used)
                    .put("reserved", reserved).put("usableRemaining", Math.round(remaining * 100.0) / 100.0)
                    .put("usageRatio", Math.round(ratio * 10000.0) / 10000.0).put("unknown", false).put("level", level)
            )
        }
        return JSONObject().put("ok", true).put("rows", out).put("count", out.length())
    }

    private class WorkloadFailure(message: String) : RuntimeException(message)
}
