package com.holad.app

import android.Manifest
import android.app.Activity
import android.bluetooth.BluetoothA2dp
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothHeadset
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.provider.MediaStore
import android.provider.Settings
import android.util.Log
import android.view.ViewGroup
import android.webkit.WebView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Channel
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.util.Locale
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException

@InvokeArg
class SaveLogFileArgs {
    var content: String? = null
    var fileName: String? = null
}

@InvokeArg
class MediaMetadataArgs {
    var title: String? = null
    var artist: String? = null
    var album: String? = null
    var artwork: String? = null
    var duration: Double? = null // seconds
}

@InvokeArg
class PlaybackStateArgs {
    var isPlaying: Boolean = false
    var position: Double? = null // seconds
    var playbackRate: Float? = null
    var isStreaming: Boolean = true
    var manageAudioFocus: Boolean = true
}

@InvokeArg
class RegisterMediaListenerArgs {
    lateinit var handler: Channel
}

@TauriPlugin
class MediaSessionPlugin(private val activity: Activity) : Plugin(activity), MediaService.MediaActionListener {

    companion object {
        private const val TAG = "MediaSessionPlugin"
        private const val DEVICE_CHANGE_DEBOUNCE_MS = 1200L

        var instance: MediaSessionPlugin? = null
            private set

        @JvmStatic
        private external fun nativeLog(level: String, scope: String, message: String)

        fun logToNative(level: String, scope: String, message: String) {
            try {
                nativeLog(level, scope, message)
            } catch (_: UnsatisfiedLinkError) {
            } catch (_: Throwable) {
            }
        }
    }

    private var mediaService: MediaService? = null
    private var isBound: Boolean = false
    private var mediaChannel: Channel? = null

    private var pendingTitle: String? = null
    private var pendingArtist: String? = null
    private var pendingAlbum: String? = null
    private var pendingDurationMs: Long = 0L
    private var pendingArtworkUrl: String? = null
    private var pendingIsPlaying: Boolean = false
    private var pendingPositionMs: Long = 0L
    private var pendingSpeed: Float = 1.0f
    private var pendingIsStreaming: Boolean = true
    private var pendingManageAudioFocus: Boolean = true

    private var webView: WebView? = null
    private val mainHandler = Handler(Looper.getMainLooper())

    // Audio device & Bluetooth tracking
    private var audioManager: AudioManager? = null
    private var bluetoothAdapter: BluetoothAdapter? = null
    @Volatile
    private var a2dpProfile: BluetoothA2dp? = null
    @Volatile
    private var headsetProfile: BluetoothHeadset? = null
    private var profileListener: BluetoothProfile.ServiceListener? = null
    private var deviceChangeReceiver: BroadcastReceiver? = null
    private var audioDeviceCallback: AudioDeviceCallback? = null
    private val deviceExecutor: ExecutorService = Executors.newSingleThreadExecutor()

    @Volatile
    private var wasHeadphones: Boolean = false

    @Volatile
    private var lastConnectedBtDeviceName: String? = null

    @Volatile
    private var isAppActive: Boolean = true

    @Volatile
    private var lastNativeDeviceChangeTimeMs: Long = 0L

    private val serviceConnection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, service: IBinder?) {
            Log.i(TAG, "MediaService connected successfully via ServiceConnection!")
            val binder = service as? MediaService.LocalBinder
            val svc = binder?.getService()
            mediaService = svc
            svc?.setMediaActionListener(this@MediaSessionPlugin)

            if (pendingTitle != null) {
                svc?.updateMetadata(pendingTitle ?: "", pendingArtist ?: "", pendingAlbum ?: "", pendingDurationMs, pendingArtworkUrl)
            }
            if (pendingIsPlaying || pendingPositionMs > 0) {
                svc?.updatePlaybackState(pendingIsPlaying, pendingPositionMs, pendingSpeed, pendingIsStreaming, pendingManageAudioFocus)
            }
        }

        override fun onServiceDisconnected(name: ComponentName?) {
            Log.w(TAG, "MediaService disconnected from ServiceConnection")
            mediaService?.setMediaActionListener(null)
            mediaService = null
        }
    }

    init {
        instance = this
        MediaService.appContext = activity.applicationContext
        Log.i(TAG, "MediaSessionPlugin instantiated! Starting bindMediaService & audio device tracking...")
        bindMediaService()
        initAudioDeviceTracking()
    }

    override fun load(webView: WebView) {
        super.load(webView)
        this.webView = webView
        Log.i(TAG, "load called with webView: $webView")
    }

    private fun getActiveWebView(): WebView? {
        if (webView != null) return webView
        try {
            val decorView = activity.window?.decorView
            if (decorView is ViewGroup) {
                val found = findWebView(decorView)
                if (found != null) {
                    webView = found
                    return found
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to find WebView in hierarchy", e)
        }
        return null
    }

    private fun findWebView(group: ViewGroup): WebView? {
        for (i in 0 until group.childCount) {
            val child = group.getChildAt(i)
            if (child is WebView) return child
            if (child is ViewGroup) {
                val nested = findWebView(child)
                if (nested != null) return nested
            }
        }
        return null
    }

    fun evaluateJs(js: String) {
        val wv = getActiveWebView()
        if (wv != null) {
            wv.post {
                try {
                    wv.evaluateJavascript(js, null)
                } catch (e: Exception) {
                    Log.e(TAG, "evaluateJavascript post failed", e)
                }
            }
        } else {
            activity.runOnUiThread {
                try {
                    getActiveWebView()?.evaluateJavascript(js, null)
                } catch (e: Exception) {
                    Log.e(TAG, "evaluateJavascript runOnUiThread failed", e)
                }
            }
        }
    }

    private fun dispatchCustomEvent(eventName: String, detailJson: String? = null) {
        val safeEventName = JSONObject.quote(eventName)
        val js = if (detailJson != null) {
            "(function(){try{window.dispatchEvent(new CustomEvent($safeEventName,{detail:$detailJson}));}catch(e){console.error('[$TAG] event error:',e);}})();"
        } else {
            "(function(){try{window.dispatchEvent(new CustomEvent($safeEventName));}catch(e){console.error('[$TAG] event error:',e);}})();"
        }
        evaluateJs(js)
    }

    private fun bindMediaService() {
        try {
            val intent = Intent(activity, MediaService::class.java)
            activity.bindService(intent, serviceConnection, Context.BIND_AUTO_CREATE)
            isBound = true
            Log.i(TAG, "bindService initiated successfully")
        } catch (e: Exception) {
            Log.e(TAG, "Failed to bind MediaService", e)
        }
    }

    // --- Lifecycle ---

    override fun onResume() {
        super.onResume()
        dispatchAppStateChange(true)
    }

    override fun onPause() {
        super.onPause()
        dispatchAppStateChange(false)
    }

    override fun onStop() {
        super.onStop()
        dispatchAppStateChange(false)
    }

    private fun dispatchAppStateChange(isActive: Boolean) {
        if (isAppActive == isActive) return
        isAppActive = isActive
        val payload = JSObject().apply { put("isActive", isActive) }
        try {
            trigger("appStateChange", payload)
        } catch (e: Exception) {
            Log.e(TAG, "Failed to trigger appStateChange", e)
        }
        dispatchCustomEvent("holad:appstatechange", """{"isActive":$isActive}""")
    }

    override fun onDestroy(activity: AppCompatActivity) {
        if (isBound) {
            mediaService?.setMediaActionListener(null)
            try {
                this.activity.unbindService(serviceConnection)
            } catch (_: Exception) {}
            isBound = false
        }
        cleanupAudioDeviceTracking()
        if (instance === this) {
            instance = null
        }
        super.onDestroy(activity)
    }

    // --- Audio Device & Bluetooth Tracking ---

    private fun initAudioDeviceTracking() {
        audioManager = activity.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        initBluetooth()
        registerDeviceChangeReceiver()
        registerAudioDeviceCallback()

        runOnDeviceExecutor {
            val initialDevice = getOutputDeviceJs()
            val isHeadphones = initialDevice.optBoolean("isHeadphones", false)
            wasHeadphones = isHeadphones
            MediaService.isHeadphonesActive = isHeadphones
            Log.i(TAG, "Audio device tracking initialized. Initial isHeadphones=$isHeadphones")
        }
    }

    private fun initBluetooth() {
        try {
            val bm = activity.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
            bluetoothAdapter = bm?.adapter ?: @Suppress("DEPRECATION") BluetoothAdapter.getDefaultAdapter()

            bluetoothAdapter?.let { adapter ->
                profileListener = object : BluetoothProfile.ServiceListener {
                    override fun onServiceConnected(profile: Int, proxy: BluetoothProfile) {
                        if (profile == BluetoothProfile.A2DP) {
                            a2dpProfile = proxy as? BluetoothA2dp
                            Log.d(TAG, "Bluetooth A2DP profile proxy connected")
                            handleDeviceStateChange("a2dp_profile_connected")
                        } else if (profile == BluetoothProfile.HEADSET) {
                            headsetProfile = proxy as? BluetoothHeadset
                            Log.d(TAG, "Bluetooth Headset profile proxy connected")
                            handleDeviceStateChange("headset_profile_connected")
                        }
                    }

                    override fun onServiceDisconnected(profile: Int) {
                        if (profile == BluetoothProfile.A2DP) {
                            a2dpProfile = null
                            Log.d(TAG, "Bluetooth A2DP profile proxy disconnected")
                        } else if (profile == BluetoothProfile.HEADSET) {
                            headsetProfile = null
                            Log.d(TAG, "Bluetooth Headset profile proxy disconnected")
                        }
                    }
                }
                adapter.getProfileProxy(activity, profileListener, BluetoothProfile.A2DP)
                adapter.getProfileProxy(activity, profileListener, BluetoothProfile.HEADSET)
            }
        } catch (e: Exception) {
            Log.w(TAG, "Failed to initialize Bluetooth profile proxies", e)
        }
    }

    private fun registerDeviceChangeReceiver() {
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(ctx: Context?, intent: Intent?) {
                val action = intent?.action ?: return
                Log.d(TAG, "deviceChangeReceiver action: $action")

                when (action) {
                    AudioManager.ACTION_AUDIO_BECOMING_NOISY -> {
                        Log.i(TAG, "ACTION_AUDIO_BECOMING_NOISY received in plugin")
                        if (wasHeadphones || MediaService.isPlaybackActive) {
                            triggerEmergencyPause("audio_becoming_noisy")
                        }
                        handleDeviceStateChange("audio_becoming_noisy")
                    }
                    BluetoothDevice.ACTION_ACL_CONNECTED,
                    BluetoothA2dp.ACTION_CONNECTION_STATE_CHANGED,
                    BluetoothHeadset.ACTION_CONNECTION_STATE_CHANGED -> {
                        val device = extractBluetoothDevice(intent)
                        if (device != null) {
                            val name = getDeviceName(device)
                            if (isValidDeviceName(name)) {
                                lastConnectedBtDeviceName = name
                            }
                        }
                        if (BluetoothDevice.ACTION_ACL_CONNECTED == action) {
                            MediaService.lastBluetoothAclConnectedTime = SystemClock.uptimeMillis()
                            notifyHeadphonesConnected("bluetooth_acl_connected")
                        }
                        handleDeviceStateChange("bluetooth_connected")
                        mainHandler.postDelayed({ handleDeviceStateChange("bluetooth_connected_delayed") }, 200L)
                    }
                    BluetoothDevice.ACTION_ACL_DISCONNECTED -> {
                        Log.i(TAG, "ACTION_ACL_DISCONNECTED received")
                        val device = extractBluetoothDevice(intent)
                        if (device != null) {
                            val name = getDeviceName(device)
                            if (name != null && name == lastConnectedBtDeviceName) {
                                lastConnectedBtDeviceName = null
                            }
                        }
                        if (wasHeadphones) {
                            Log.i(TAG, "ACL disconnected while wasHeadphones=true -> emergency pause")
                            triggerEmergencyPause("bluetooth_acl_disconnected")
                        }
                        handleDeviceStateChange("bluetooth_acl_disconnected")
                        mainHandler.postDelayed({ handleDeviceStateChange("bluetooth_acl_disconnected_verify") }, 150L)
                    }
                    Intent.ACTION_HEADSET_PLUG -> {
                        val state = intent.getIntExtra("state", -1)
                        Log.d(TAG, "ACTION_HEADSET_PLUG state=$state")
                        if (state == 0 && wasHeadphones) {
                            Log.i(TAG, "Wired headset unplugged while wasHeadphones=true -> emergency pause")
                            triggerEmergencyPause("headset_unplugged")
                        } else if (state == 1) {
                            Log.i(TAG, "Wired headset plugged in -> notify headphones connected")
                            notifyHeadphonesConnected("headset_plugged")
                        }
                        handleDeviceStateChange("headset_plug_changed")
                    }
                    else -> handleDeviceStateChange("generic_change")
                }
            }
        }

        val filter = IntentFilter().apply {
            addAction(AudioManager.ACTION_AUDIO_BECOMING_NOISY)
            addAction(Intent.ACTION_HEADSET_PLUG)
            addAction(BluetoothDevice.ACTION_ACL_CONNECTED)
            addAction(BluetoothDevice.ACTION_ACL_DISCONNECTED)
            addAction(BluetoothHeadset.ACTION_CONNECTION_STATE_CHANGED)
            addAction(BluetoothA2dp.ACTION_CONNECTION_STATE_CHANGED)
        }

        try {
            ContextCompat.registerReceiver(activity, receiver, filter, ContextCompat.RECEIVER_EXPORTED)
            deviceChangeReceiver = receiver
        } catch (e: Exception) {
            Log.e(TAG, "Failed to register deviceChangeReceiver", e)
        }
    }

    private fun registerAudioDeviceCallback() {
        val am = audioManager ?: return
        val callback = object : AudioDeviceCallback() {
            override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>?) {
                Log.d(TAG, "onAudioDevicesAdded")
                handleDeviceStateChange("audio_devices_added")
            }

            override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>?) {
                Log.d(TAG, "onAudioDevicesRemoved")
                handleDeviceStateChange("audio_devices_removed")
            }
        }
        audioDeviceCallback = callback
        am.registerAudioDeviceCallback(callback, mainHandler)
    }

    private fun cleanupAudioDeviceTracking() {
        deviceChangeReceiver?.let {
            try { activity.unregisterReceiver(it) } catch (_: Exception) {}
            deviceChangeReceiver = null
        }
        audioDeviceCallback?.let { cb ->
            try { audioManager?.unregisterAudioDeviceCallback(cb) } catch (_: Exception) {}
            audioDeviceCallback = null
        }
        bluetoothAdapter?.let { adapter ->
            try {
                a2dpProfile?.let { adapter.closeProfileProxy(BluetoothProfile.A2DP, it) }
                headsetProfile?.let { adapter.closeProfileProxy(BluetoothProfile.HEADSET, it) }
            } catch (_: Exception) {}
            a2dpProfile = null
            headsetProfile = null
        }
        deviceExecutor.shutdownNow()
    }

    private fun runOnDeviceExecutor(task: () -> Unit) {
        if (deviceExecutor.isShutdown) return
        try {
            deviceExecutor.execute(task)
        } catch (e: RejectedExecutionException) {
            Log.w(TAG, "deviceExecutor rejected task (shutting down)", e)
        }
    }

    private fun notifyNativeAudioDeviceChanged(reason: String) {
        val now = SystemClock.uptimeMillis()
        if (now - lastNativeDeviceChangeTimeMs < DEVICE_CHANGE_DEBOUNCE_MS) {
            return
        }
        lastNativeDeviceChangeTimeMs = now
        try {
            nativeOnAudioDeviceChanged(reason)
        } catch (_: UnsatisfiedLinkError) {
        } catch (e: Exception) {
            Log.w(TAG, "nativeOnAudioDeviceChanged failed for reason=$reason", e)
        }
    }

    private fun handleDeviceStateChange(triggerReason: String) {
        runOnDeviceExecutor {
            val currentDevice = getOutputDeviceJs()
            val isNowHeadphones = currentDevice.optBoolean("isHeadphones", false)
            val prevHeadphones = wasHeadphones
            wasHeadphones = isNowHeadphones
            MediaService.isHeadphonesActive = isNowHeadphones
            val devName = currentDevice.optString("name", "unknown")
            val devType = currentDevice.optString("type", "unknown")
            logToNative(
                "info",
                "AudioDevice",
                "deviceStateChange reason=$triggerReason type=$devType headphones=$prevHeadphones->$isNowHeadphones name=$devName"
            )
            notifyNativeAudioDeviceChanged(triggerReason)

            mainHandler.post {
                if (prevHeadphones && !isNowHeadphones) {
                    Log.i(TAG, "Device state transition from headphones to speaker [reason: $triggerReason] -> emergency pause")
                    triggerEmergencyPause(triggerReason)
                }
                emitOutputDeviceChanged(currentDevice)
            }
        }
    }

    private fun emitOutputDeviceChanged(device: JSObject) {
        try {
            trigger("outputDeviceChanged", device)
        } catch (e: Exception) {
            Log.e(TAG, "Failed to trigger outputDeviceChanged", e)
        }
        dispatchCustomEvent("holad:outputdevicechanged", device.toString())
    }

    private fun notifyHeadphonesConnected(reason: String) {
        Log.i(TAG, "Headphones connected, reason: $reason")
        runOnDeviceExecutor {
            val currentDevice = getOutputDeviceJs()
            mainHandler.post {
                val data = JSObject().apply {
                    put("reason", reason)
                    put("device", currentDevice)
                }
                try {
                    trigger("headphonesConnected", data)
                } catch (e: Exception) {
                    Log.e(TAG, "Failed to trigger headphonesConnected", e)
                }
                val detail = JSONObject().apply {
                    put("reason", reason)
                    put("device", JSONObject(currentDevice.toString()))
                }
                dispatchCustomEvent("holad:headphonesconnected", detail.toString())
            }
        }
    }

    private fun triggerEmergencyPause(reason: String) {
        if (wasHeadphones || MediaService.isHeadphonesActive) {
            MediaService.markPlaybackPaused()
        }
        Log.i(TAG, "Triggering emergency pause, reason: $reason")
        try {
            nativeOnMediaAction("pause", -1.0)
        } catch (_: UnsatisfiedLinkError) {
        }
        val data = JSObject().apply { put("reason", reason) }
        try {
            trigger("audioBecomingNoisy", data)
        } catch (e: Exception) {
            Log.e(TAG, "Failed to trigger audioBecomingNoisy", e)
        }
        val detail = JSONObject().apply { put("reason", reason) }
        dispatchCustomEvent("holad:audiobecomingnoisy", detail.toString())
    }

    private fun extractBluetoothDevice(intent: Intent): BluetoothDevice? {
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE, BluetoothDevice::class.java)
            } else {
                @Suppress("DEPRECATION")
                intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE)
            }
        } catch (e: Exception) {
            Log.w(TAG, "Error extracting BluetoothDevice from intent", e)
            null
        }
    }

    private fun hasBluetoothConnectPermission(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            ContextCompat.checkSelfPermission(activity, Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED
        } else {
            true
        }
    }

    private fun getDeviceName(device: BluetoothDevice?): String? {
        if (device == null || !hasBluetoothConnectPermission()) return null
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val alias = device.alias
                if (!alias.isNullOrBlank()) return alias.trim()
            }
            val name = device.name
            if (!name.isNullOrBlank()) name.trim() else null
        } catch (e: SecurityException) {
            Log.w(TAG, "SecurityException reading Bluetooth device name", e)
            null
        } catch (e: Exception) {
            Log.w(TAG, "Error reading Bluetooth device name", e)
            null
        }
    }

    private fun isGenericDriverName(name: String?): Boolean {
        if (name.isNullOrBlank()) return true
        val lower = name.trim().lowercase(Locale.ROOT)
        return lower.contains("a2dp") ||
            lower.contains("primary-out") ||
            lower.contains("primary_out") ||
            lower.contains("primary out") ||
            lower.contains("speaker") ||
            lower.contains("динамик") ||
            lower.contains("audio out") ||
            lower.contains("audio_out") ||
            lower.contains("audio mixer") ||
            lower.contains("mixer") ||
            lower.contains("микшер") ||
            lower.contains("media audio") ||
            lower.contains("submix") ||
            lower.contains("telephony") ||
            lower.contains("builtin") ||
            lower.contains("built-in") ||
            lower.contains("default") ||
            lower.contains("unknown") ||
            lower.contains("audiooutput") ||
            lower == "phone" ||
            lower == "android"
    }

    private fun isValidDeviceName(name: String?): Boolean {
        return !name.isNullOrBlank() && !isGenericDriverName(name)
    }

    private fun getConnectedBluetoothDeviceName(activeDev: AudioDeviceInfo?): String {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && activeDev != null && bluetoothAdapter != null && hasBluetoothConnectPermission()) {
            try {
                val address = activeDev.address
                if (!address.isNullOrEmpty() && BluetoothAdapter.checkBluetoothAddress(address)) {
                    val dev = bluetoothAdapter?.getRemoteDevice(address)
                    val name = getDeviceName(dev)
                    if (isValidDeviceName(name)) return name!!
                }
            } catch (e: Exception) {
                Log.w(TAG, "Error resolving remote device by address", e)
            }
        }

        if (hasBluetoothConnectPermission() && a2dpProfile != null) {
            try {
                a2dpProfile?.connectedDevices?.forEach { dev ->
                    val name = getDeviceName(dev)
                    if (isValidDeviceName(name)) return name!!
                }
            } catch (e: SecurityException) {
                Log.w(TAG, "SecurityException getting A2DP devices", e)
            } catch (e: Exception) {
                Log.w(TAG, "Error getting A2DP devices", e)
            }
        }

        if (hasBluetoothConnectPermission() && headsetProfile != null) {
            try {
                headsetProfile?.connectedDevices?.forEach { dev ->
                    val name = getDeviceName(dev)
                    if (isValidDeviceName(name)) return name!!
                }
            } catch (e: SecurityException) {
                Log.w(TAG, "SecurityException getting Headset devices", e)
            } catch (e: Exception) {
                Log.w(TAG, "Error getting Headset devices", e)
            }
        }

        if (isValidDeviceName(lastConnectedBtDeviceName)) {
            return lastConnectedBtDeviceName!!
        }

        val prodStr = activeDev?.productName?.toString()?.trim()
        if (isValidDeviceName(prodStr)) {
            return prodStr!!
        }

        return "Bluetooth-наушники"
    }

    fun getOutputDeviceJs(): JSObject {
        val ret = JSObject()
        try {
            val am = audioManager ?: (activity.getSystemService(Context.AUDIO_SERVICE) as? AudioManager)?.also {
                audioManager = it
            }
            if (am == null) {
                return ret.apply {
                    put("name", "Динамик телефона")
                    put("type", "speaker")
                    put("isHeadphones", false)
                }
            }

            val devices = am.getDevices(AudioManager.GET_DEVICES_OUTPUTS)

            // 1. Bluetooth Audio (A2DP, BLE Headset, BLE Speaker, SCO)
            for (dev in devices) {
                val type = dev.type
                var isBt = type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP ||
                    type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    isBt = isBt ||
                        type == AudioDeviceInfo.TYPE_BLE_HEADSET ||
                        type == AudioDeviceInfo.TYPE_BLE_SPEAKER ||
                        type == AudioDeviceInfo.TYPE_BLE_BROADCAST
                }
                if (isBt) {
                    return ret.apply {
                        put("name", getConnectedBluetoothDeviceName(dev))
                        put("type", "bluetooth")
                        put("isHeadphones", true)
                    }
                }
            }

            // 2. Wired Headphones / Headset / USB Headset
            for (dev in devices) {
                val type = dev.type
                var isWired = type == AudioDeviceInfo.TYPE_WIRED_HEADSET ||
                    type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    isWired = isWired || type == AudioDeviceInfo.TYPE_USB_HEADSET
                }
                if (isWired) {
                    val prodStr = dev.productName?.toString()?.trim()
                    val name = if (isValidDeviceName(prodStr)) prodStr!! else "Проводные наушники"
                    return ret.apply {
                        put("name", name)
                        put("type", "wired")
                        put("isHeadphones", true)
                    }
                }
            }

            // 3. USB Audio Device
            for (dev in devices) {
                if (dev.type == AudioDeviceInfo.TYPE_USB_DEVICE) {
                    val prodStr = dev.productName?.toString()?.trim()
                    val name = if (isValidDeviceName(prodStr)) prodStr!! else "USB Audio"
                    return ret.apply {
                        put("name", name)
                        put("type", "wired")
                        put("isHeadphones", true)
                    }
                }
            }

            return ret.apply {
                put("name", "Динамик телефона")
                put("type", "speaker")
                put("isHeadphones", false)
            }
        } catch (e: Exception) {
            Log.e(TAG, "Error resolving output device", e)
            return ret.apply {
                put("name", "Динамик телефона")
                put("type", "speaker")
                put("isHeadphones", false)
            }
        }
    }

    // --- MediaService.MediaActionListener ---

    private external fun nativeOnMediaAction(action: String, seekTimeSec: Double): Boolean

    private external fun nativeOnAudioDeviceChanged(reason: String)

    override fun onMediaAction(action: String, extras: Long?) {
        Log.i(TAG, "onMediaAction received: action=$action, extras=$extras")
        val handledNatively = when (action) {
            "nexttrack", "previoustrack", "play", "pause", "stop", "duck", "unduck", "seekto" -> {
                val seekSec = if (extras != null) extras / 1000.0 else -1.0
                try {
                    nativeOnMediaAction(action, seekSec)
                } catch (_: UnsatisfiedLinkError) {
                    false
                }
            }
            else -> false
        }
        if (handledNatively) {
            Log.i(TAG, "onMediaAction handled natively: action=$action")
            return
        }

        val payload = JSObject().apply {
            put("action", action)
            if (extras != null) {
                put("seekTime", extras / 1000.0)
            }
        }

        val channel = mediaChannel
        if (channel != null) {
            try {
                channel.send(payload)
                return
            } catch (e: Exception) {
                Log.e(TAG, "Failed to send through mediaChannel, falling back to trigger", e)
            }
        }

        try {
            trigger("mediaAction", payload)
        } catch (e: Exception) {
            Log.e(TAG, "Failed to trigger mediaAction, falling back to evaluateJs", e)
            val safeAction = JSONObject.quote(action)
            val seekArg = if (extras != null) "${extras / 1000.0}" else "undefined"
            val js = """
                (function() {
                    try {
                        window.dispatchEvent(new CustomEvent('holad:mediasession:action', { detail: { action: $safeAction, seekTime: $seekArg } }));
                    } catch (e) {
                        console.error('[MediaSessionPlugin] eval error:', e);
                    }
                })();
            """.trimIndent()
            evaluateJs(js)
        }
    }

    // --- Tauri Commands ---

    @Command
    fun registerMediaListener(invoke: Invoke) {
        val args = invoke.parseArgs(RegisterMediaListenerArgs::class.java)
        mediaChannel = args.handler
        Log.i(TAG, "registerMediaListener: Channel registered successfully!")
        invoke.resolve()
    }

    @Command
    fun setMetadata(invoke: Invoke) {
        val args = invoke.parseArgs(MediaMetadataArgs::class.java)
        val title = args.title ?: ""
        val artist = args.artist ?: ""
        val album = args.album ?: ""
        val durationMs = ((args.duration ?: 0.0) * 1000).toLong()
        val artworkUrl = args.artwork

        Log.i(TAG, "setMetadata command: title='$title', artist='$artist', duration=${durationMs}ms, artwork=$artworkUrl")

        pendingTitle = title
        pendingArtist = artist
        pendingAlbum = album
        pendingDurationMs = durationMs
        pendingArtworkUrl = artworkUrl

        val svc = mediaService ?: MediaService.instance
        svc?.updateMetadata(title, artist, album, durationMs, artworkUrl)
        invoke.resolve()
    }

    @Command
    fun setPlaybackState(invoke: Invoke) {
        val args = invoke.parseArgs(PlaybackStateArgs::class.java)
        val isPlaying = args.isPlaying
        val positionMs = ((args.position ?: 0.0) * 1000).toLong()
        val speed = args.playbackRate ?: 1.0f
        val isStreaming = args.isStreaming
        val manageAudioFocus = args.manageAudioFocus

        Log.i(TAG, "setPlaybackState command: isPlaying=$isPlaying, position=${positionMs}ms, speed=$speed, isStreaming=$isStreaming, manageAudioFocus=$manageAudioFocus")

        pendingIsPlaying = isPlaying
        pendingPositionMs = positionMs
        pendingSpeed = speed
        pendingIsStreaming = isStreaming
        pendingManageAudioFocus = manageAudioFocus

        val svc = mediaService ?: MediaService.instance
        if (isPlaying && !MediaService.isAppInForeground && (!MediaService.isRunning || svc == null)) {
            try {
                val intent = Intent(activity, MediaService::class.java).apply {
                    putExtra("extra_title", pendingTitle)
                    putExtra("extra_artist", pendingArtist)
                    putExtra("extra_album", pendingAlbum)
                    putExtra("extra_duration", pendingDurationMs)
                    putExtra("extra_artwork", pendingArtworkUrl)
                }
                ContextCompat.startForegroundService(activity, intent)
                Log.i(TAG, "ContextCompat.startForegroundService invoked for MediaService with metadata: title='$pendingTitle', artist='$pendingArtist'")
            } catch (e: Exception) {
                Log.e(TAG, "Failed to startForegroundService", e)
            }
        }

        svc?.updatePlaybackState(isPlaying, positionMs, speed, isStreaming, manageAudioFocus)
        invoke.resolve()
    }

    @Command
    fun stop(invoke: Invoke) {
        Log.i(TAG, "stop command invoked")
        pendingTitle = null
        pendingIsPlaying = false
        mediaService?.handleStop()
        invoke.resolve()
    }

    @Command
    fun getOutputDevice(invoke: Invoke) {
        if (deviceExecutor.isShutdown) {
            invoke.resolve(getOutputDeviceJs())
            return
        }
        runOnDeviceExecutor {
            invoke.resolve(getOutputDeviceJs())
        }
    }

    @Command
    fun moveToBackground(invoke: Invoke) {
        activity.moveTaskToBack(true)
        invoke.resolve()
    }

    @Command
    fun isIgnoringBatteryOptimizations(invoke: Invoke) {
        val ret = JSObject()
        val ignoring = try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                val pm = activity.getSystemService(Context.POWER_SERVICE) as? PowerManager
                pm?.isIgnoringBatteryOptimizations(activity.packageName) ?: false
            } else {
                true
            }
        } catch (e: Exception) {
            Log.w(TAG, "isIgnoringBatteryOptimizations failed", e)
            logToNative("warn", "Battery", "isIgnoringBatteryOptimizations failed: ${e.message}")
            false
        }
        logToNative("debug", "Battery", "isIgnoringBatteryOptimizations=$ignoring")
        ret.put("ignoring", ignoring)
        invoke.resolve(ret)
    }

    @Command
    fun requestIgnoreBatteryOptimizations(invoke: Invoke) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            logToNative("info", "Battery", "requestIgnoreBatteryOptimizations skipped (API < 23)")
            invoke.resolve()
            return
        }
        activity.runOnUiThread {
            try {
                val directIntent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                    data = Uri.parse("package:${activity.packageName}")
                }
                activity.startActivity(directIntent)
                logToNative("info", "Battery", "Opened ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS")
                invoke.resolve()
            } catch (e: Exception) {
                Log.w(TAG, "Direct battery optimization dialog failed, falling back to settings", e)
                logToNative("warn", "Battery", "Direct intent failed (${e.message}), trying fallback")
                try {
                    val fallbackIntent = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
                    activity.startActivity(fallbackIntent)
                    logToNative("info", "Battery", "Opened ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS fallback")
                    invoke.resolve()
                } catch (e2: Exception) {
                    Log.e(TAG, "Fallback battery optimization settings failed", e2)
                    logToNative("error", "Battery", "Fallback intent failed: ${e2.message}")
                    invoke.reject(e2.message ?: "Failed to open battery optimization settings")
                }
            }
        }
    }

    @Command
    fun saveLogFile(invoke: Invoke) {
        val args = invoke.parseArgs(SaveLogFileArgs::class.java)
        val content = args.content ?: ""
        val rawName = args.fileName?.trim().takeUnless { it.isNullOrEmpty() } ?: "holad-session.log"
        val safeName = rawName.replace(Regex("[^a-zA-Z0-9._-]"), "_")

        Thread {
            try {
                val bytes = content.toByteArray(Charsets.UTF_8)
                val savedPath: String
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    val resolver = activity.contentResolver
                    val collection = MediaStore.Downloads.EXTERNAL_CONTENT_URI
                    // Replace previous export with the same name so Downloads never bloats
                    try {
                        resolver.delete(
                            collection,
                            "${MediaStore.Downloads.DISPLAY_NAME} = ?",
                            arrayOf(safeName)
                        )
                    } catch (_: Exception) {}
                    val values = ContentValues().apply {
                        put(MediaStore.Downloads.DISPLAY_NAME, safeName)
                        put(MediaStore.Downloads.MIME_TYPE, "text/plain")
                        put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                        put(MediaStore.Downloads.IS_PENDING, 1)
                    }
                    val uri = resolver.insert(collection, values)
                        ?: throw IllegalStateException("MediaStore.Downloads.insert returned null")
                    resolver.openOutputStream(uri)?.use { out ->
                        out.write(bytes)
                        out.flush()
                    } ?: throw IllegalStateException("Failed to open output stream for $uri")
                    values.clear()
                    values.put(MediaStore.Downloads.IS_PENDING, 0)
                    resolver.update(uri, values, null, null)
                    savedPath = "Downloads/$safeName"
                } else {
                    val downloadsDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
                    if (!downloadsDir.exists()) downloadsDir.mkdirs()
                    val outFile = File(downloadsDir, safeName)
                    FileOutputStream(outFile, false).use { out ->
                        out.write(bytes)
                        out.flush()
                    }
                    savedPath = outFile.absolutePath
                }
                logToNative("info", "Logs", "Exported log file to $savedPath (${bytes.size} bytes)")
                invoke.resolve(JSObject().apply { put("path", savedPath) })
            } catch (e: Exception) {
                Log.e(TAG, "saveLogFile failed", e)
                logToNative("error", "Logs", "saveLogFile failed: ${e.message}")
                invoke.reject("Failed to save log file: ${e.message}", e)
            }
        }.start()
    }
}
