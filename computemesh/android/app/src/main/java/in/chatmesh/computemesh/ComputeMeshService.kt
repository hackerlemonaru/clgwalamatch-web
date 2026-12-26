package `in`.chatmesh.computemesh

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import org.json.JSONObject

/**
 * Android 15 `connectedDevice` foreground service. Started only by an explicit
 * user action from the Activity while it is visible. Screen-off operation uses
 * a partial wake lock and a low-latency Wi-Fi lock only while actively
 * accepting companion work; both are released on pause/stop.
 */
class ComputeMeshService : Service() {
    private lateinit var authStore: AuthStore
    private lateinit var taskStore: TaskStore
    private lateinit var executor: WorkloadExecutor
    private lateinit var scope: CoroutineScope
    private lateinit var state: ServiceState
    private var transport: TransportServer? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var foregroundStarted = false

    override fun onCreate() {
        super.onCreate()
        authStore = AuthStore(this)
        taskStore = TaskStore(this)
        state = ServiceState()
        state.workerCount = 2
        state.port = PORT
        scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        executor = WorkloadExecutor(this, taskStore, maxWorkers = state.workerCount, recoveryQuotaMiB = 250)
        createNotificationChannel()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action ?: ACTION_START) {
            ACTION_START -> {
                startInForeground()
                startCompanion()
            }
            ACTION_STOP -> {
                stopCompanion("operator_stop")
                stopForeground(STOP_FOREGROUND_REMOVE)
                foregroundStarted = false
                stopSelf()
            }
            ACTION_PAUSE -> {
                state.paused.set(true)
                releaseRunLocks()
                publishStatus()
                updateNotification()
            }
            ACTION_RESUME -> {
                state.paused.set(false)
                if (state.running.get()) acquireRunLocks()
                publishStatus()
                updateNotification()
            }
            ACTION_DRAIN -> {
                state.draining.set(true)
                publishStatus()
                updateNotification()
            }
            ACTION_UNDRAIN -> {
                state.draining.set(false)
                publishStatus()
                updateNotification()
            }
            ACTION_ROTATE_TOKEN -> {
                authStore.rotateToken()
                transport?.disconnectActive("token_rotated")
                publishStatus()
            }
        }
        return START_NOT_STICKY
    }

    private fun startInForeground() {
        if (foregroundStarted) return
        val notification = buildNotification("Waiting for NOVA companion")
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIF_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE)
        } else {
            startForeground(NOTIF_ID, notification)
        }
        foregroundStarted = true
    }

    private fun startCompanion() {
        if (state.running.get()) {
            publishStatus()
            updateNotification()
            return
        }
        state.running.set(true)
        state.paused.set(false)
        state.draining.set(false)
        state.startedAt = System.currentTimeMillis()
        state.lastError = null
        state.fatalServerError = null
        authStore.getOrCreateToken()
        val now = System.currentTimeMillis()
        taskStore.prune(now)
        executor.pruneRecovery(now)
        acquireRunLocks()
        transport = TransportServer(
            context = this,
            authStore = authStore,
            store = taskStore,
            executor = executor,
            state = state,
            scope = scope,
            onStateChanged = {
                publishStatus()
                updateNotification()
            },
            port = PORT
        ).also { it.start() }
        publishStatus()
        updateNotification()
    }

    private fun stopCompanion(reason: String) {
        state.running.set(false)
        state.connected.set(false)
        state.peerNodeId = null
        transport?.stop()
        transport = null
        executor.cancelAll(reason)
        releaseRunLocks()
        publishStatus()
    }

    private fun acquireRunLocks() {
        try {
            if (wakeLock == null) {
                val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "ComputeMesh:Work").apply {
                    setReferenceCounted(false)
                }
            }
            wakeLock?.acquire(6 * 60 * 60 * 1000L)
        } catch (_: Exception) {
            // ignore lock failure; FGS still runs
        }
        try {
            if (wifiLock == null) {
                val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
                wifiLock = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_LOW_LATENCY, "ComputeMesh:Wifi").apply {
                    setReferenceCounted(false)
                }
            }
            wifiLock?.acquire()
        } catch (_: Exception) {
            // Wi-Fi lock is best effort
        }
    }

    private fun releaseRunLocks() {
        try {
            if (wakeLock?.isHeld == true) wakeLock?.release()
        } catch (_: Exception) {
            // ignore
        }
        try {
            if (wifiLock?.isHeld == true) wifiLock?.release()
        } catch (_: Exception) {
            // ignore
        }
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val manager = getSystemService(NotificationManager::class.java)
            val channel = NotificationChannel(
                CHANNEL_ID,
                "ComputeMesh companion",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Connected-device companion service for NOVA ComputeMesh"
                setShowBadge(false)
            }
            manager.createNotificationChannel(channel)
        }
    }

    private fun buildNotification(text: String): Notification {
        val open = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
        }
        return builder
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle("ChatMesh ComputeMesh")
            .setContentText(text)
            .setContentIntent(open)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .build()
    }

    private fun updateNotification() {
        if (!foregroundStarted) return
        val status = when {
            !state.running.get() -> "Stopped"
            state.paused.get() -> "Paused"
            state.draining.get() -> "Draining"
            state.connected.get() -> "Connected to ${state.peerNodeId ?: "NOVA"} - aux tasks only"
            else -> "Listening on port ${state.port} (screen-off capable)"
        }
        try {
            val manager = getSystemService(NotificationManager::class.java)
            manager.notify(NOTIF_ID, buildNotification(status))
        } catch (_: Exception) {
            // ignore notification refresh errors
        }
    }

    private fun publishStatus() {
        try {
            val snapshot = state.snapshot()
            snapshot.put("queue", JSONObject(taskStore.counts() as Map<*, *>))
            snapshot.put("activeTasks", taskStore.activeCount())
            snapshot.put("recoveryBytes", executor.recoveryBytes())
            snapshot.put("tokenConfigured", authStore.hasToken())
            snapshot.put("auxiliaryOnly", true)
            snapshot.put("updatedAt", System.currentTimeMillis())
            state.lastTelemetryJson?.let { snapshot.put("telemetry", JSONObject(it)) }
            getSharedPreferences(STATUS_PREFS, Context.MODE_PRIVATE)
                .edit()
                .putString(STATUS_KEY, snapshot.toString())
                .apply()
        } catch (_: Exception) {
            // status view is best effort
        }
    }

    override fun onDestroy() {
        stopCompanion("service_destroy")
        executor.shutdown()
        scope.cancel()
        taskStore.close()
        super.onDestroy()
    }

    companion object {
        const val ACTION_START = "in.chatmesh.computemesh.action.START"
        const val ACTION_STOP = "in.chatmesh.computemesh.action.STOP"
        const val ACTION_PAUSE = "in.chatmesh.computemesh.action.PAUSE"
        const val ACTION_RESUME = "in.chatmesh.computemesh.action.RESUME"
        const val ACTION_DRAIN = "in.chatmesh.computemesh.action.DRAIN"
        const val ACTION_UNDRAIN = "in.chatmesh.computemesh.action.UNDRAIN"
        const val ACTION_ROTATE_TOKEN = "in.chatmesh.computemesh.action.ROTATE_TOKEN"
        const val STATUS_PREFS = "computemesh_status"
        const val STATUS_KEY = "status"
        const val CHANNEL_ID = "computemesh_companion"
        const val NOTIF_ID = 47801
        private const val PORT = 47800
    }
}
