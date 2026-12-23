package `in`.chatmesh.computemesh

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper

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

/** Durable bounded task state for recoverable execution after process death. */
class TaskStore(context: Context) : SQLiteOpenHelper(context.applicationContext, "computemesh.db", null, 1) {
    init {
        setWriteAheadLoggingEnabled(true)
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
            put("payload", payloadJson)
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
            put("result", resultJson)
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

    /** Bounded persistent state: terminal rows pruned by age and count. */
    @Synchronized
    fun prune(now: Long, maxTerminal: Int = 500, maxAgeMs: Long = 24 * 60 * 60 * 1000L) {
        writableDatabase.delete(
            "tasks",
            "status IN ('completed','failed','cancelled','interrupted') AND updated_at < ?",
            arrayOf((now - maxAgeMs).toString())
        )
        writableDatabase.execSQL(
            "DELETE FROM tasks WHERE status IN ('completed','failed','cancelled','interrupted') AND id NOT IN " +
                "(SELECT id FROM tasks WHERE status IN ('completed','failed','cancelled','interrupted') ORDER BY updated_at DESC LIMIT $maxTerminal)"
        )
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
