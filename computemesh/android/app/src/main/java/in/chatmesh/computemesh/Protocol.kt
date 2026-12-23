package `in`.chatmesh.computemesh

import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import java.util.Locale
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * Mirror of lib/chatmesh/computemesh/protocol.mjs (version 1). The same
 * canonical JSON, HMAC signing input and AES-256-GCM key derivation are used
 * on both sides. This file must stay byte-for-byte compatible with the Node
 * implementation and its tests.
 */
object Protocol {
    const val VERSION = 1
    const val REPLAY_TOLERANCE_MS = 120_000L
    const val MAX_ENVELOPE_BYTES = 6 * 1024 * 1024

    val MESSAGE_TYPES = setOf(
        "hello", "hello_ack", "heartbeat", "task_offer", "task_accept", "task_result",
        "task_error", "task_cancel", "task_progress", "drain", "pause", "resume", "ack",
        "ping", "pong", "error"
    )

    val WORKLOADS = listOf(
        "realtime-hint", "outbox-batch", "presence-typing", "backup-compress",
        "backup-checksum", "backup-encrypt", "backup-store", "image-process",
        "provider-health", "quota-math"
    )

    private val MAX_PAYLOAD_BYTES = mapOf(
        "realtime-hint" to 32 * 1024,
        "outbox-batch" to 256 * 1024,
        "presence-typing" to 8 * 1024,
        "backup-compress" to 2 * 1024 * 1024,
        "backup-checksum" to 2 * 1024 * 1024,
        "backup-encrypt" to 2 * 1024 * 1024,
        "backup-store" to 4 * 1024 * 1024,
        "image-process" to 4 * 1024 * 1024,
        "provider-health" to 128 * 1024,
        "quota-math" to 64 * 1024
    )

    private val FORBIDDEN_KEYS = setOf(
        "shell", "cmd", "command", "exec", "spawn", "credentials", "credential",
        "databaseUrl", "database_url", "masterKey", "privateKey", "apiKey",
        "providerKey", "password", "secret", "token"
    )

    private val random = SecureRandom()

    fun canonicalJson(value: Any?): String = when (value) {
        null, JSONObject.NULL -> "null"
        is Boolean -> if (value) "true" else "false"
        is Int, is Long, is Short, is Byte -> value.toString()
        is Float, is Double -> numberString((value as Number).toDouble())
        is String -> quote(value)
        is JSONArray -> buildString {
            append('[')
            for (i in 0 until value.length()) {
                if (i > 0) append(',')
                append(canonicalJson(if (value.isNull(i)) null else value.get(i)))
            }
            append(']')
        }
        is JSONObject -> {
            val keys = value.keys().asSequence().toList().sorted()
            buildString {
                append('{')
                keys.forEachIndexed { index, key ->
                    if (index > 0) append(',')
                    append(quote(key))
                    append(':')
                    append(canonicalJson(if (value.isNull(key)) null else value.get(key)))
                }
                append('}')
            }
        }
        is Map<*, *> -> {
            val keys = value.keys.map { it.toString() }.sorted()
            buildString {
                append('{')
                keys.forEachIndexed { index, key ->
                    if (index > 0) append(',')
                    append(quote(key))
                    append(':')
                    append(canonicalJson(value[key]))
                }
                append('}')
            }
        }
        is Array<*> -> value.joinToString(prefix = "[", postfix = "]", separator = ",") { canonicalJson(it) }
        else -> throw IllegalArgumentException("unsupported_canonical_value")
    }

    private fun numberString(value: Double): String {
        require(value.isFinite()) { "non_finite_number" }
        if (value == Math.floor(value) && !value.isInfinite()) return value.toLong().toString()
        return String.format(Locale.US, "%.6f", value).trimEnd('0').trimEnd('.')
    }

    private fun quote(value: String): String {
        val out = StringBuilder("\"")
        for (ch in value) {
            when (ch) {
                '"' -> out.append("\\\"")
                '\\' -> out.append("\\\\")
                '\n' -> out.append("\\n")
                '\r' -> out.append("\\r")
                '\t' -> out.append("\\t")
                '\b' -> out.append("\\b")
                '\u000C' -> out.append("\\f")
                else -> if (ch.code < 0x20) {
                    out.append(String.format(Locale.US, "\\u%04x", ch.code))
                } else {
                    out.append(ch)
                }
            }
        }
        return out.append('"').toString()
    }

    private fun deriveKey(secret: String): ByteArray {
        require(secret.length >= 16) { "pairing_token_too_short" }
        return MessageDigest.getInstance("SHA-256")
            .digest("chatmesh-computemesh-transport-v1:$secret".toByteArray(Charsets.UTF_8))
    }

    private fun signingInput(envelope: JSONObject): String = listOf(
        envelope.getInt("v").toString(),
        envelope.getString("type"),
        envelope.getString("id"),
        envelope.getLong("ts").toString(),
        envelope.getString("nodeId"),
        envelope.getString("nonce"),
        envelope.getString("enc")
    ).joinToString("\n")

    private fun hmacHex(input: String, key: ByteArray): String {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(key, "HmacSHA256"))
        return mac.doFinal(input.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
    }

    private fun seal(payload: JSONObject, key: ByteArray): String {
        val iv = ByteArray(12).also { random.nextBytes(it) }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, iv))
        val sealed = cipher.doFinal(canonicalJson(payload).toByteArray(Charsets.UTF_8))
        require(sealed.size > 16) { "invalid_sealed_payload" }
        // Node protocol v1 uses three dot-separated parts: iv.ciphertext.tag.
        // JCE returns ciphertext||tag from doFinal, so split the 16-byte tag.
        val ciphertext = sealed.copyOfRange(0, sealed.size - 16)
        val tag = sealed.copyOfRange(sealed.size - 16, sealed.size)
        val encoder = Base64.getEncoder()
        return "${encoder.encodeToString(iv)}.${encoder.encodeToString(ciphertext)}.${encoder.encodeToString(tag)}"
    }

    private fun open(sealed: String, key: ByteArray): JSONObject {
        val parts = sealed.split(".")
        require(parts.size == 3) { "invalid_sealed_payload" }
        val decoder = Base64.getDecoder()
        val iv = decoder.decode(parts[0])
        val ciphertext = decoder.decode(parts[1])
        val tag = decoder.decode(parts[2])
        require(iv.size == 12 && tag.size == 16) { "invalid_sealed_payload" }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, iv))
        val plaintext = cipher.doFinal(ciphertext + tag)
        return JSONObject(String(plaintext, Charsets.UTF_8))
    }

    fun createEnvelope(type: String, nodeId: String, payload: JSONObject, secret: String, now: Long = System.currentTimeMillis()): JSONObject {
        require(MESSAGE_TYPES.contains(type)) { "unknown_message_type:$type" }
        require(nodeId.isNotEmpty() && nodeId.length <= 64) { "invalid_node_id" }
        val key = deriveKey(secret)
        val nonceBytes = ByteArray(16).also { random.nextBytes(it) }
        val idBytes = ByteArray(12).also { random.nextBytes(it) }
        val encoder = Base64.getEncoder()
        val envelope = JSONObject()
        envelope.put("v", VERSION)
        envelope.put("type", type)
        envelope.put("id", idBytes.joinToString("") { "%02x".format(it) })
        envelope.put("ts", now)
        envelope.put("nodeId", nodeId)
        envelope.put("nonce", encoder.encodeToString(nonceBytes))
        envelope.put("enc", seal(payload, key))
        envelope.put("hmac", hmacHex(signingInput(envelope), key))
        return envelope
    }

    data class VerifyResult(val ok: Boolean, val payload: JSONObject?, val reason: String? = null)

    fun verifyEnvelope(envelope: JSONObject, secret: String, now: Long = System.currentTimeMillis(), replayWindow: ReplayWindow? = null): VerifyResult {
        return try {
            if (envelope.optInt("v", -1) != VERSION) return VerifyResult(false, null, "unsupported_version")
            val type = envelope.optString("type", "")
            if (!MESSAGE_TYPES.contains(type)) return VerifyResult(false, null, "unknown_message_type")
            val id = envelope.opt("id") as? String ?: return VerifyResult(false, null, "invalid_envelope_fields")
            val nodeId = envelope.opt("nodeId") as? String ?: return VerifyResult(false, null, "invalid_envelope_fields")
            val nonce = envelope.opt("nonce") as? String ?: return VerifyResult(false, null, "invalid_envelope_fields")
            val enc = envelope.opt("enc") as? String ?: return VerifyResult(false, null, "invalid_envelope_fields")
            val hmac = envelope.opt("hmac") as? String ?: return VerifyResult(false, null, "invalid_envelope_fields")
            if (!envelope.has("ts") || nodeId.isEmpty() || nodeId.length > 64) {
                return VerifyResult(false, null, "invalid_envelope_fields")
            }
            val ts = envelope.optLong("ts", 0L)
            if (ts <= 0L) return VerifyResult(false, null, "invalid_envelope_fields")
            if (enc.length > MAX_ENVELOPE_BYTES / 2) return VerifyResult(false, null, "envelope_too_large")
            if (Math.abs(now - ts) > REPLAY_TOLERANCE_MS) return VerifyResult(false, null, "timestamp_out_of_window")
            val key = deriveKey(secret)
            val expected = hmacHex(signingInput(envelope), key)
            if (!MessageDigest.isEqual(expected.toByteArray(Charsets.UTF_8), hmac.toByteArray(Charsets.UTF_8))) {
                return VerifyResult(false, null, "bad_hmac")
            }
            if (replayWindow != null && !replayWindow.checkAndStore(nonce, now)) {
                return VerifyResult(false, null, "replay_detected")
            }
            val payload = open(enc, key)
            VerifyResult(true, payload)
        } catch (error: Exception) {
            VerifyResult(false, null, error.message?.take(80) ?: "verify_failed")
        }
    }

    private fun findForbiddenKey(value: Any?, depth: Int = 0): String? {
        if (depth > 8) return "payload_too_deep"
        when (value) {
            is JSONObject -> {
                val keys = value.keys()
                while (keys.hasNext()) {
                    val key = keys.next()
                    if (FORBIDDEN_KEYS.contains(key)) return key
                    val hit = findForbiddenKey(if (value.isNull(key)) null else value.get(key), depth + 1)
                    if (hit != null) return hit
                }
            }
            is JSONArray -> for (i in 0 until value.length()) {
                val hit = findForbiddenKey(if (value.isNull(i)) null else value.get(i), depth + 1)
                if (hit != null) return hit
            }
        }
        return null
    }

    fun validateWorkloadPayload(workload: String, payload: JSONObject): String? {
        if (!WORKLOADS.contains(workload)) return "workload_not_allowed"
        val forbidden = findForbiddenKey(payload)
        if (forbidden != null) return "forbidden_key:$forbidden"
        val limit = MAX_PAYLOAD_BYTES[workload] ?: return "workload_not_allowed"
        val bytes = canonicalJson(payload).toByteArray(Charsets.UTF_8).size
        if (bytes > limit) return "payload_too_large"
        when (workload) {
            "realtime-hint" -> {
                val hint = payload.optJSONObject("hint") ?: return "hint_required"
                if (hint.has("body") || hint.has("text") || hint.has("content")) return "hint_must_be_content_free"
            }
            "backup-compress", "backup-checksum", "backup-encrypt", "backup-store", "image-process" -> {
                if (payload.optString("dataBase64", "").isEmpty()) return "dataBase64_required"
            }
            "outbox-batch" -> if (payload.optJSONArray("events") == null) return "events_required"
        }
        if (workload == "backup-encrypt") {
            val keyBase64 = payload.optString("keyBase64", "")
            if (keyBase64.length < 16) return "ephemeral_keyBase64_required"
            val key = try {
                Base64.getDecoder().decode(keyBase64)
            } catch (_: IllegalArgumentException) {
                return "ephemeral_keyBase64_required"
            }
            if (key.size != 32) return "key_must_be_32_bytes"
            key.fill(0)
        }
        return null
    }

    fun validateTaskOffer(payload: JSONObject): String? {
        val taskId = payload.opt("taskId") as? String ?: return "taskId_invalid"
        if (taskId.length < 4 || taskId.length > 80) return "taskId_invalid"
        val fencing = payload.opt("fencingToken") as? String ?: return "fencingToken_required"
        if (fencing.isEmpty()) return "fencingToken_required"
        if (!payload.has("deadlineAt") || !payload.has("leaseUntil")) return "deadlines_required"
        if (!payload.has("attempt") || payload.optInt("attempt", 0) < 1) return "attempt_invalid"
        val workload = payload.opt("workload") as? String ?: return "workload_not_allowed"
        val inner = payload.opt("payload") as? JSONObject ?: return "payload_required"
        return validateWorkloadPayload(workload, inner)
    }
}

class ReplayWindow(
    private val toleranceMs: Long = Protocol.REPLAY_TOLERANCE_MS,
    private val maxEntries: Int = 4096
) {
    private val seen = LinkedHashMap<String, Long>()

    @Synchronized
    fun checkAndStore(nonce: String, at: Long = System.currentTimeMillis()): Boolean {
        prune(at)
        if (seen.containsKey(nonce)) return false
        seen[nonce] = at
        while (seen.size > maxEntries) {
            val first = seen.keys.firstOrNull() ?: break
            seen.remove(first)
        }
        return true
    }

    @Synchronized
    private fun prune(now: Long) {
        val iterator = seen.entries.iterator()
        while (iterator.hasNext()) {
            val entry = iterator.next()
            if (now - entry.value > toleranceMs) iterator.remove()
        }
    }
}
