package `in`.chatmesh.computemesh

import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.hardware.usb.UsbManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import android.os.StatFs
import org.json.JSONObject
import java.io.File
import kotlin.math.roundToInt

/** Bounded, sanitized device telemetry used for scheduling and automatic throttling. */
object Telemetry {
    fun collect(context: Context, appState: String, workerCount: Int, queueDepth: Int, recoveryBytes: Long): JSONObject {
        val json = JSONObject()
        val power = context.getSystemService(Context.POWER_SERVICE) as PowerManager
        val activity = context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager

        val batteryIntent = try {
            context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        } catch (_: Exception) {
            null
        }
        val rawTemp = batteryIntent?.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, Int.MIN_VALUE) ?: Int.MIN_VALUE
        val tempC = if (rawTemp == Int.MIN_VALUE) null else rawTemp / 10.0
        val level = batteryIntent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)?.takeIf { it >= 0 }
        val scale = batteryIntent?.getIntExtra(BatteryManager.EXTRA_SCALE, 100)?.takeIf { it > 0 } ?: 100
        val status = batteryIntent?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
        val charging = status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL

        val memInfo = ActivityManager.MemoryInfo()
        activity.getMemoryInfo(memInfo)
        val totalMemMiB = memInfo.totalMem / 1048576.0
        val availableMemMiB = memInfo.availMem / 1048576.0

        val stat = try {
            StatFs(context.filesDir.absolutePath)
        } catch (_: Exception) {
            null
        }
        val freeStorageMiB = if (stat != null) stat.availableBytes / 1048576.0 else null

        var wifiConnected = false
        var wifiRssi: Int? = null
        var linkSpeedMbps: Int? = null
        try {
            val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
            val caps = cm.getNetworkCapabilities(cm.activeNetwork)
            wifiConnected = caps?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true
            val wm = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
            val info = wm.connectionInfo
            if (info != null && info.networkId != -1) {
                if (info.rssi in -120..0) wifiRssi = info.rssi
                if (info.linkSpeed > 0) linkSpeedMbps = info.linkSpeed
            }
        } catch (_: Exception) {
            // Some Android versions restrict Wi-Fi detail without location; RSSI/link speed are optional.
        }

        var usbDevices = 0
        var usbAccessories = 0
        try {
            val usb = context.getSystemService(Context.USB_SERVICE) as UsbManager
            usbDevices = usb.deviceList.size
            usbAccessories = usb.accessoryList?.size ?: 0
        } catch (_: Exception) {
            // optional hardware telemetry
        }

        val thermalStatus = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) power.currentThermalStatus else null
        val cpuLoad = try {
            val load1 = File("/proc/loadavg").readText().trim().split(" ").firstOrNull()?.toDoubleOrNull()
            if (load1 != null) (load1 / Runtime.getRuntime().availableProcessors() * 100.0).coerceIn(0.0, 100.0) else null
        } catch (_: Exception) {
            null
        }

        json.put("batteryTempC", tempC ?: JSONObject.NULL)
        json.put("batteryLevel", if (level != null) (level * 100.0 / scale).roundToInt() else JSONObject.NULL)
        json.put("charging", charging)
        json.put("thermalStatus", thermalStatus ?: JSONObject.NULL)
        json.put("availableMemMiB", Math.round(availableMemMiB * 10.0) / 10.0)
        json.put("totalMemMiB", Math.round(totalMemMiB * 10.0) / 10.0)
        json.put("freeStorageMiB", freeStorageMiB?.let { Math.round(it * 10.0) / 10.0 } ?: JSONObject.NULL)
        json.put("rttMs", JSONObject.NULL)
        json.put("cpuLoadPercent", cpuLoad?.let { Math.round(it * 10.0) / 10.0 } ?: JSONObject.NULL)
        json.put("workerCount", workerCount)
        json.put("queueDepth", queueDepth)
        json.put("appState", appState)
        json.put("screenOn", power.isInteractive)
        json.put("recoveryBytes", recoveryBytes)
        json.put("wifiConnected", wifiConnected)
        json.put("wifiRssiDbm", wifiRssi ?: JSONObject.NULL)
        json.put("linkSpeedMbps", linkSpeedMbps ?: JSONObject.NULL)
        json.put("usbAttached", usbDevices > 0 || usbAccessories > 0)
        json.put("usbDeviceCount", usbDevices)
        json.put("usbAccessoryCount", usbAccessories)
        return json
    }
}
