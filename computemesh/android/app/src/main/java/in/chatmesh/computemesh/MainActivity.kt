package `in`.chatmesh.computemesh

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Typeface
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import org.json.JSONObject
import java.util.concurrent.Executors

/**
 * Minimal companion control panel. No background auto-start: the operator
 * explicitly starts/stops/pauses/drains the connectedDevice foreground service.
 */
class MainActivity : Activity() {
    private lateinit var authStore: AuthStore
    private lateinit var statusView: TextView
    private lateinit var tokenView: TextView
    private lateinit var pauseButton: Button
    private lateinit var drainButton: Button
    private val handler = Handler(Looper.getMainLooper())
    private val io = Executors.newSingleThreadExecutor()
    private var lastStatus: JSONObject? = null

    private val poller = object : Runnable {
        override fun run() {
            refreshStatus()
            handler.postDelayed(this, 1000L)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        authStore = AuthStore(this)
        setContentView(buildUi())
        refreshStatus()
    }

    private fun buildUi(): View {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(36, 48, 36, 48)
        }
        root.addView(TextView(this).apply {
            text = "ChatMesh ComputeMesh"
            textSize = 24f
            setTypeface(typeface, Typeface.BOLD)
        })
        root.addView(TextView(this).apply {
            text = "Auxiliary POCO M6 5G companion for NOVA. It handles stateless, content-free hints, outbox processing, checksums/compression/encryption and bounded recovery storage. Canonical chat ACKs and cloud messaging never depend on this phone. NOVA and POCO share one internet connection; this is not independent ISP redundancy."
            textSize = 13f
            setPadding(0, 12, 0, 20)
        })

        root.addView(button("Start companion (connectedDevice)") {
            requestNotificationPermissionIfNeeded()
            sendAction(ComputeMeshService.ACTION_START, foreground = true)
        })
        root.addView(button("Stop companion") {
            sendAction(ComputeMeshService.ACTION_STOP)
            refreshStatus()
        })

        val controls = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        pauseButton = button("Pause") {
            val paused = lastStatus?.optBoolean("paused", false) == true
            sendAction(if (paused) ComputeMeshService.ACTION_RESUME else ComputeMeshService.ACTION_PAUSE)
            refreshStatus()
        }
        drainButton = button("Drain") {
            val draining = lastStatus?.optBoolean("draining", false) == true
            sendAction(if (draining) ComputeMeshService.ACTION_UNDRAIN else ComputeMeshService.ACTION_DRAIN)
            refreshStatus()
        }
        controls.addView(pauseButton, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        controls.addView(drainButton, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        root.addView(controls)

        root.addView(button("Show pairing token (for NOVA)") {
            io.execute {
                val token = authStore.getOrCreateToken()
                runOnUiThread {
                    tokenView.text = "Pairing token (copy to NOVA /etc/chatmesh/computemesh.token, mode 600):\n$token"
                    tokenView.visibility = View.VISIBLE
                }
            }
        })
        root.addView(button("Rotate pairing token (revokes old token)") {
            val running = lastStatus?.optBoolean("running", false) == true
            if (running) sendAction(ComputeMeshService.ACTION_ROTATE_TOKEN)
            io.execute {
                val token = if (running) {
                    Thread.sleep(250)
                    authStore.getToken() ?: authStore.getOrCreateToken()
                } else {
                    authStore.rotateToken()
                }
                runOnUiThread {
                    tokenView.text = "New pairing token (update NOVA, then restart daemon):\n$token"
                    tokenView.visibility = View.VISIBLE
                    refreshStatus()
                }
            }
        })

        tokenView = TextView(this).apply {
            visibility = View.GONE
            textSize = 13f
            typeface = Typeface.MONOSPACE
            setTextIsSelectable(true)
            setPadding(0, 12, 0, 12)
        }
        root.addView(tokenView)

        root.addView(TextView(this).apply {
            text = "Status"
            textSize = 18f
            setPadding(0, 24, 0, 8)
            setTypeface(typeface, Typeface.BOLD)
        })
        statusView = TextView(this).apply {
            textSize = 13f
            typeface = Typeface.MONOSPACE
            setTextIsSelectable(true)
            setPadding(0, 0, 0, 24)
            gravity = Gravity.START
        }
        root.addView(statusView)

        root.addView(TextView(this).apply {
            text = "Resource policy: 1–2 bounded workers, 320 MB normal memory budget, 250 MB encrypted recovery cache, automatic pause under thermal/memory/storage pressure. Screen-off work uses a wake lock and low-latency Wi-Fi lock only while active. No root, no shell executor, no production database keys, no provider control keys."
            textSize = 12f
        })

        return ScrollView(this).apply { addView(root) }
    }

    private fun button(label: String, onClick: () -> Unit): Button =
        Button(this).apply {
            text = label
            isAllCaps = false
            setOnClickListener { onClick() }
        }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1001)
        }
    }

    private fun sendAction(action: String, foreground: Boolean = false) {
        val intent = Intent(this, ComputeMeshService::class.java).setAction(action)
        try {
            if (foreground) {
                startForegroundService(intent)
            } else {
                startService(intent)
            }
        } catch (_: Exception) {
            // Service start restrictions: user must keep Activity visible while starting.
        }
    }

    private fun refreshStatus() {
        val raw = getSharedPreferences(ComputeMeshService.STATUS_PREFS, MODE_PRIVATE)
            .getString(ComputeMeshService.STATUS_KEY, null)
        val status = try {
            if (raw != null) JSONObject(raw) else null
        } catch (_: Exception) {
            null
        }
        lastStatus = status
        if (status == null) {
            statusView.text = "No status yet. Press Start companion."
            pauseButton.text = "Pause"
            drainButton.text = "Drain"
            return
        }
        val queued = status.optJSONObject("queue") ?: JSONObject()
        val telemetry = status.optJSONObject("telemetry") ?: JSONObject()
        val text = buildString {
            appendLine("Running: ${if (status.optBoolean("running")) "yes" else "no"}")
            appendLine("Connected to NOVA: ${if (status.optBoolean("connected")) "yes (${status.optString("peerNodeId", "?")})" else "no"}")
            appendLine("Paused: ${status.optBoolean("paused")}   Draining: ${status.optBoolean("draining")}")
            appendLine("Port: ${status.optInt("port")}   Workers: ${status.optInt("workerCount")}")
            appendLine("Tasks: offered=${queued.optInt("offered")} executing=${queued.optInt("executing")} completed=${queued.optInt("completed")} failed=${queued.optInt("failed")} interrupted=${queued.optInt("interrupted")}")
            appendLine("Counters: accepted=${status.optLong("accepted")} completed=${status.optLong("completed")} failed=${status.optLong("failed")} cancelled=${status.optLong("cancelled")} stale=${status.optLong("staleIgnored")} authFailures=${status.optLong("authFailures")}")
            appendLine("Recovery storage bytes: ${status.optLong("recoveryBytes")} / ${250L * 1024 * 1024}")
            appendLine("Battery: ${optText(telemetry, "batteryTempC")} C, ${optText(telemetry, "batteryLevel")}%, charging=${optText(telemetry, "charging")}")
            appendLine("Thermal status: ${optText(telemetry, "thermalStatus")}   Screen on: ${optText(telemetry, "screenOn")}")
            appendLine("RAM available: ${optText(telemetry, "availableMemMiB")} MiB / ${optText(telemetry, "totalMemMiB")} MiB")
            appendLine("Storage free: ${optText(telemetry, "freeStorageMiB")} MiB")
            appendLine("Wi-Fi connected: ${optText(telemetry, "wifiConnected")} rssi=${optText(telemetry, "wifiRssiDbm")} dBm link=${optText(telemetry, "linkSpeedMbps")} Mbps")
            appendLine("USB attached: ${optText(telemetry, "usbAttached")} (devices=${optText(telemetry, "usbDeviceCount")}, accessories=${optText(telemetry, "usbAccessoryCount")})")
            appendLine("Last error: ${if (status.isNull("lastError")) "none" else status.optString("lastError")}")
            append("Auxiliary only: canonical ACKs are never based on phone tasks.")
        }
        statusView.text = text
        pauseButton.text = if (status.optBoolean("paused")) "Resume" else "Pause"
        drainButton.text = if (status.optBoolean("draining")) "Undrain" else "Drain"
    }

    private fun optText(obj: JSONObject, key: String): String =
        if (!obj.has(key) || obj.isNull(key)) "n/a" else obj.opt(key).toString()

    override fun onResume() {
        super.onResume()
        handler.removeCallbacks(poller)
        handler.post(poller)
    }

    override fun onPause() {
        handler.removeCallbacks(poller)
        super.onPause()
    }

    override fun onDestroy() {
        io.shutdownNow()
        super.onDestroy()
    }
}
