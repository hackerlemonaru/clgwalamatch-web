package `in`.chatmesh.computemesh

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import org.json.JSONArray
import org.json.JSONObject

data class StoredTask(
    val id: String,
    val workload: String,
    val payload: String,
    val status: String,
    val attempts: Int,
    val leaseUntil: Long,
    val deadlineAt: Long,
    val fencingToken: String?,
    val result: String?,
    val error: String?,
    val createdAt: Long,
    val updatedAt: Long
)

/**
 * Durable bounded task state for recoverable execution after process death.
 *
 * B102: sensitive payload fields (backup plaintext, ephemeral backup keys,
 * private image bytes and base64 results) are never persisted in SQLite.
 * Active execution uses the in-memory payload delivered in the task offer.
 * Terminal rows are bounded by age, count and total stored bytes.
 */
class TaskStore(context: Context) : SQLiteOpenHelper(context.applicationContext, "computemesh.db", null, 1) {
    init {
        setWriteAheadLoggingEnabled(true)
    }

    companion object {
        private val SENSITIVE_KEYS = setOf(
            "dataBase64",
            "keyBase64",
            "ivBase64",
            "secret",
            "token",
            "password",
            "privateKey"
        )
        const val MAX_STORED_JSON_BYTES = 64 * 1024
        const val DEFAULT_MAX_STORAGE_BYTES = 2 * 1024 * 1024L

        private fun redactTree(value: Any?): Pair<Any?, Boolean> = when (value) {
            is JSONObject -> {
                val out = JSONObject()
                var changed = false
                val keys = value.keys()
                while (keys.hasNext()) {
                    val key = keys.next()
                    if (SENSITIVE_KEYS.contains(key)) {
                        out.put(key, "[redacted]")
                        changed = true
                    } else {
                        val (child, childChanged) = redactTree(value.opt(key))
                        out.put(key, child ?: JSONObject.NULL)
                        if (childChanged) changed = true
                    }
                }
                out to changed
            }
            is JSONArray -> {
                val out = JSONArray()
                var changed = false
                for (i in 0 until value.length()) {
                    val (child, childChanged) = redactTree(value.opt(i))
                    out.put(child ?: JSONObject.NULL)
                    if (childChanged) changed = true
                }
                out to changed
            }
            else -> value to false
        }

        /** Keeps non-sensitive metadata but strips private/secret fields. */
        fun sanitizeForStorage(rawJson: String?, result: Boolean = false): String {
            if (rawJson.isNullOrEmpty()) return rawJson ?: "{}"
            return try {
                val parsed = JSONObject(rawJson)
                val (redacted, changed) = redactTree(parsed)
                val obj = redacted as? JSONObject ?: JSONObject()
                if (changed) {
                    obj.put(if (result) "resultRedacted" else "payloadRedacted", true)
                    obj.put(if (result) "ephemeralResult" else "ephemeralInput", true)
                }
                var encoded = obj.toString()
                if (encoded.toByteArray(Charsets.UTF_8).size > MAX_STORED_JSON_BYTES) {
                    val bounded = JSONObject()
                    bounded.put(if (result) "resultRedacted" else "payloadRedacted", true)
                    bounded.put(if (result) "ephemeralResult" else "ephemeralInput", true)
                    bounded.put("truncated", true)
                    bounded.put("originalBytes", encoded.toByteArray(Charsets.UTF_8).size)
                    // Retain only small, non-sensitive scalar metadata.
                    val keys = obj.keys()
                    while (keys.hasNext()) {
                        val key = keys.next()
                        if (SENSITIVE_KEYS.contains(key)) continue
                        val value = obj.opt(key)
                        if (value is String || value is Number || value is Boolean) {
                            val small = value.toString()
                            if (small.length <= 256 && !key.contains("data", ignoreCase = true) &&
                                !key.contains("key", ignoreCase = true) && !key.contains("body", ignoreCase = true) &&
                                !key.contains("content", ignoreCase = true)
                            ) {
                                bounded.put(key, value)
                            }
                        }
                    }
                    encoded = bounded.toString()
                }
                encoded
            } catch (_: Exception) {
                JSONObject()
                    .put(if (result) "resultRedacted" else "payloadRedacted", true)
                    .put(if (result) "ephemeralResult" else "ephemeralInput", true)
                    .put("unparseable", true)
                    .toString()
            }
        }
    }

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE tasks (
                id TEXT PRIMARY KEY,
                workload TEXT NOT NULL,
                payload TEXT NOT NULL,
                status TEXT NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0,
                lease_until INTEGER NOT NULL DEFAULT 0,
                deadline_at INTEGER NOT NULL DEFAULT 0,
                fencing_token TEXT,
                result TEXT,
                error TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            )
            """.trimIndent()
        )
        db.execSQL("CREATE INDEX tasks_status_updated_idx ON tasks(status, updated_at)")
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        // Version 1; future migrations must preserve pending/recoverable rows.
    }

    @Synchronized
    fun getTask(taskId: String): StoredTask? {
        readableDatabase.rawQuery(
            "SELECT id, workload, payload, status, attempts, lease_until, deadline_at, fencing_token, result, error, created_at, updated_at FROM tasks WHERE id = ?",
            arrayOf(taskId)
        ).use { cursor ->
            if (!cursor.moveToFirst()) return null
            return StoredTask(
                id = cursor.getString(0),
                workload = cursor.getString(1),
                payload = cursor.getString(2),
                status = cursor.getString(3),
                attempts = cursor.getInt(4),
                leaseUntil = cursor.getLong(5),
                deadlineAt = cursor.getLong(6),
                fencingToken = if (cursor.isNull(7)) null else cursor.getString(7),
                result = if (cursor.isNull(8)) null else cursor.getString(8),
                error = if (cursor.isNull(9)) null else cursor.getString(9),
                createdAt = cursor.getLong(10),
                updatedAt = cursor.getLong(11)
            )
        }
    }

    @Synchronized
    fun recordOffer(
        taskId: String,
        workload: String,
        payloadJson: String,
        attempt: Int,
        leaseUntil: Long,
        deadlineAt: Long,
        fencingToken: String,
        now: Long
    ) {
        val values = ContentValues().apply {
            put("id", taskId)
            put("workload", workload)
            put("payload", sanitizeForStorage(payloadJson, result = false))
            put("status", "offered")
            put("attempts", attempt)
            put("lease_until", leaseUntil)
            put("deadline_at", deadlineAt)
            put("fencing_token", fencingToken)
            put("result", null as String?)
            put("error", null as String?)
            put("created_at", now)
            put("updated_at", now)
        }
        writableDatabase.insertWithOnConflict("tasks", null, values, SQLiteDatabase.CONFLICT_REPLACE)
    }

    @Synchronized
    fun markExecuting(taskId: String, fencingToken: String, now: Long): Boolean {
        val values = ContentValues().apply {
            put("status", "executing")
            put("updated_at", now)
        }
        val rows = writableDatabase.update(
            "tasks", values, "id = ? AND fencing_token = ? AND status = ?",
            arrayOf(taskId, fencingToken, "offered")
        )
        return rows > 0
    }

    @Synchronized
    fun extendLease(taskId: String, fencingToken: String, leaseUntil: Long, now: Long): Boolean {
        val values = ContentValues().apply {
            put("lease_until", leaseUntil)
            put("updated_at", now)
        }
        return writableDatabase.update(
            "tasks", values, "id = ? AND fencing_token = ? AND status IN ('offered','executing')",
            arrayOf(taskId, fencingToken)
        ) > 0
    }

    @Synchronized
    fun complete(taskId: String, fencingToken: String, resultJson: String, now: Long): Boolean {
        val values = ContentValues().apply {
            put("status", "completed")
            put("result", sanitizeForStorage(resultJson, result = true))
            put("error", null as String?)
            put("updated_at", now)
        }
        return writableDatabase.update(
            "tasks", values, "id = ? AND fencing_token = ? AND status IN ('offered','executing')",
            arrayOf(taskId, fencingToken)
        ) > 0
    }

    @Synchronized
    fun fail(taskId: String, fencingToken: String, error: String, now: Long): Boolean {
        val values = ContentValues().apply {
            put("status", "failed")
            put("error", error.take(200))
            put("updated_at", now)
        }
        return writableDatabase.update(
            "tasks", values, "id = ? AND fencing_token = ? AND status IN ('offered','executing')",
            arrayOf(taskId, fencingToken)
        ) > 0
    }

    @Synchronized
    fun cancel(taskId: String, fencingToken: String?, now: Long) {
        val values = ContentValues().apply {
            put("status", "cancelled")
            put("error", "cancelled")
            put("updated_at", now)
        }
        if (fencingToken != null) {
            writableDatabase.update(
                "tasks", values, "id = ? AND fencing_token = ? AND status IN ('offered','executing')",
                arrayOf(taskId, fencingToken)
            )
        } else {
            writableDatabase.update(
                "tasks", values, "id = ? AND status IN ('offered','executing')",
                arrayOf(taskId)
            )
        }
    }

    @Synchronized
    fun interruptAll(now: Long, reason: String) {
        val values = ContentValues().apply {
            put("status", "interrupted")
            put("error", reason.take(200))
            put("updated_at", now)
        }
        writableDatabase.update("tasks", values, "status IN ('offered','executing')", null)
    }

    @Synchronized
    fun storageBytes(): Long {
        readableDatabase.rawQuery(
            "SELECT coalesce(sum(length(payload) + coalesce(length(result),0) + coalesce(length(error),0)),0) FROM tasks",
            null
        ).use { cursor ->
            return if (cursor.moveToFirst()) cursor.getLong(0) else 0L
        }
    }

    /** Bounded persistent state: age, count and byte limits on terminal rows. */
    @Synchronized
    fun prune(
        now: Long,
        maxTerminal: Int = 500,
        maxAgeMs: Long = 24 * 60 * 60 * 1000L,
        maxStorageBytes: Long = DEFAULT_MAX_STORAGE_BYTES
    ): Boolean {
        writableDatabase.delete(
            "tasks",
            "status IN ('completed','failed','cancelled','interrupted') AND updated_at < ?",
            arrayOf((now - maxAgeMs).toString())
        )
        writableDatabase.execSQL(
            "DELETE FROM tasks WHERE status IN ('completed','failed','cancelled','interrupted') AND id NOT IN " +
                "(SELECT id FROM tasks WHERE status IN ('completed','failed','cancelled','interrupted') ORDER BY updated_at DESC LIMIT $maxTerminal)"
        )
        var bytes = storageBytes()
        if (bytes <= maxStorageBytes) return true
        readableDatabase.rawQuery(
            "SELECT id, length(payload) + coalesce(length(result),0) + coalesce(length(error),0) FROM tasks " +
                "WHERE status IN ('completed','failed','cancelled','interrupted') ORDER BY updated_at ASC",
            null
        ).use { cursor ->
            val ids = ArrayList<Pair<String, Long>>()
            while (cursor.moveToNext()) ids.add(cursor.getString(0) to cursor.getLong(1))
            for ((id, size) in ids) {
                if (bytes <= maxStorageBytes) break
                writableDatabase.delete("tasks", "id = ?", arrayOf(id))
                bytes -= size
            }
        }
        return bytes <= maxStorageBytes
    }

    @Synchronized
    fun counts(): Map<String, Int> {
        val out = mutableMapOf(
            "queued" to 0, "offered" to 0, "executing" to 0, "completed" to 0,
            "failed" to 0, "cancelled" to 0, "interrupted" to 0
        )
        readableDatabase.rawQuery("SELECT status, COUNT(*) FROM tasks GROUP BY status", null).use { cursor ->
            while (cursor.moveToNext()) out[cursor.getString(0)] = cursor.getInt(1)
        }
        return out
    }

    @Synchronized
    fun activeCount(): Int {
        readableDatabase.rawQuery(
            "SELECT COUNT(*) FROM tasks WHERE status IN ('offered','executing')", null
        ).use { cursor ->
            return if (cursor.moveToFirst()) cursor.getInt(0) else 0
        }
    }
}
