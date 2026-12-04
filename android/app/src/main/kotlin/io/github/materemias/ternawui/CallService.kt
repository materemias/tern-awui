package io.github.materemias.ternawui

import android.annotation.SuppressLint
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.media.ToneGenerator
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.util.Log
import androidx.annotation.RequiresApi
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import androidx.core.app.ServiceCompat

/**
 * Runs while the page's voice call is on: keeps microphone access when the screen is off, routes audio like a
 * phone call (headset, else earpiece, or the loudspeaker on request) and shows the ongoing-call notification.
 */
class CallService : Service() {
    companion object {
        private const val ID_ONGOING = 2
        private const val ACTION_HANGUP = "io.github.materemias.ternawui.HANGUP"
        private const val PROXIMITY_MAX_MS = 4 * 60 * 60 * 1000L
        private const val BEEP_VOLUME = 60
        private const val BEEP_MS = 150
        @SuppressLint("InlinedApi")
        private val HEADSETS = setOf(
            AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
            AudioDeviceInfo.TYPE_BLE_HEADSET,
            AudioDeviceInfo.TYPE_WIRED_HEADSET,
            AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
            AudioDeviceInfo.TYPE_USB_HEADSET,
        )
        private val main = Handler(Looper.getMainLooper())
        private var instance: CallService? = null

        @Volatile
        var speaker = false
            private set

        /** Whether the page's call wants the service; a start still on its way reads it. Main thread only. */
        private var requested = false

        fun start(ctx: Context) {
            requested = true
            try {
                ctx.startForegroundService(Intent(ctx, CallService::class.java))
            } catch (e: IllegalStateException) {
                requested = false
                Log.w(TAG, "call service not allowed to start now", e)
            }
        }

        /**
         * Ends the service and removes its notification. A start still on its way must reach the foreground
         * first (Android kills an app whose foreground start stops before that), so it ends right after.
         */
        fun stop() {
            requested = false
            instance?.takeIf { it.foreground }?.shutDown()
        }

        fun setSpeaker(on: Boolean) {
            speaker = on
            main.post { instance?.route() }
        }

        /** A short, quiet beep on the call's audio path (headset, earpiece or the loudspeaker, as routed). */
        fun beep() {
            main.post {
                val tone = try {
                    ToneGenerator(AudioManager.STREAM_VOICE_CALL, BEEP_VOLUME)
                } catch (e: RuntimeException) {
                    Log.w(TAG, "beep tone unavailable", e)
                    return@post
                }
                tone.startTone(ToneGenerator.TONE_PROP_BEEP, BEEP_MS)
                main.postDelayed({ tone.release() }, BEEP_MS + 100L)
            }
        }
    }

    private lateinit var audio: AudioManager
    private var active = false
    private var foreground = false
    private var lastStart = 0
    private var proximity: PowerManager.WakeLock? = null
    private var wanted: AudioDeviceInfo? = null
    private var communicationDevice: AudioManager.OnCommunicationDeviceChangedListener? = null

    private val devices = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) = route()
        override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) = route()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
        audio = getSystemService(AudioManager::class.java)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        lastStart = startId
        if (intent?.action == ACTION_HANGUP) {
            val page = MainActivity.current?.get()
            if (page == null || !requested) shutDown() else page.hangUp()
            return START_NOT_STICKY
        }
        try {
            @SuppressLint("InlinedApi")
            val microphone = ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            ServiceCompat.startForeground(this, ID_ONGOING, notification(), microphone)
            foreground = true
        } catch (e: SecurityException) {
            return refuseForeground(e)
        } catch (e: IllegalStateException) {
            return refuseForeground(e)
        }
        if (!requested) {
            shutDown()
            return START_NOT_STICKY
        }
        if (!active) {
            active = true
            audio.mode = AudioManager.MODE_IN_COMMUNICATION
            audio.registerAudioDeviceCallback(devices, main)
            if (Build.VERSION.SDK_INT >= 31) followCommunicationDevice()
            route()
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        leaveForeground()
        if (active) {
            active = false
            audio.unregisterAudioDeviceCallback(devices)
            if (Build.VERSION.SDK_INT >= 31) {
                communicationDevice?.let { audio.removeOnCommunicationDeviceChangedListener(it) }
                communicationDevice = null
                audio.clearCommunicationDevice()
            } else {
                @Suppress("DEPRECATION")
                audio.isSpeakerphoneOn = false
                @Suppress("DEPRECATION")
                audio.stopBluetoothSco()
            }
            audio.mode = AudioManager.MODE_NORMAL
            holdProximity(false)
        }
        wanted = null
        speaker = false
        instance = null
        super.onDestroy()
    }

    /** Leaves the foreground and stops, unless a newer start is still to come. */
    private fun shutDown() {
        leaveForeground()
        stopSelfResult(lastStart)
    }

    private fun leaveForeground() {
        if (foreground) {
            foreground = false
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        }
        NotificationManagerCompat.from(this).cancel(ID_ONGOING)
    }

    private fun refuseForeground(e: RuntimeException): Int {
        Log.w(TAG, "could not run the call in the foreground", e)
        stopSelf()
        return START_NOT_STICKY
    }

    /** Puts the call back on the chosen device when something else in the process (the WebView's WebRTC) moves it. */
    @RequiresApi(31)
    private fun followCommunicationDevice() {
        val listener = AudioManager.OnCommunicationDeviceChangedListener { device ->
            val target = wanted
            if (active && target != null && device?.id != target.id) route()
        }
        communicationDevice = listener
        audio.addOnCommunicationDeviceChangedListener({ main.post(it) }, listener)
    }

    private fun route() {
        if (!active) return
        val earpiece = if (Build.VERSION.SDK_INT >= 31) routeByDevice() else routeLegacy()
        holdProximity(earpiece)
    }

    /** Returns whether the call now plays on the earpiece. */
    @RequiresApi(31)
    private fun routeByDevice(): Boolean {
        val available = audio.availableCommunicationDevices
        val target = if (speaker) {
            available.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
        } else {
            available.firstOrNull { it.type in HEADSETS }
                ?: available.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE }
        }
        wanted = target
        if (target != null && audio.communicationDevice?.id != target.id) audio.setCommunicationDevice(target)
        return target?.type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE
    }

    @Suppress("DEPRECATION")
    private fun routeLegacy(): Boolean {
        val outputs = audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
        val bluetooth = outputs.any { it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO }
        val wired = outputs.any { it.type in HEADSETS && it.type != AudioDeviceInfo.TYPE_BLUETOOTH_SCO }
        audio.isSpeakerphoneOn = speaker
        if (!speaker && bluetooth) {
            if (!audio.isBluetoothScoOn) {
                audio.startBluetoothSco()
                audio.isBluetoothScoOn = true
            }
        } else if (audio.isBluetoothScoOn) {
            audio.isBluetoothScoOn = false
            audio.stopBluetoothSco()
        }
        return !speaker && !bluetooth && !wired
    }

    private fun holdProximity(on: Boolean) {
        val held = proximity
        if (!on) {
            if (held?.isHeld == true) held.release(PowerManager.RELEASE_FLAG_WAIT_FOR_NO_PROXIMITY)
            return
        }
        if (held?.isHeld == true) return
        val power = getSystemService(PowerManager::class.java)
        if (!power.isWakeLockLevelSupported(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK)) return
        val lock = held ?: power.newWakeLock(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK, "ternawui:proximity").also {
            it.setReferenceCounted(false)
            proximity = it
        }
        lock.acquire(PROXIMITY_MAX_MS)
    }

    private fun notification() = NotificationCompat.Builder(this, CallNotifier.CHANNEL_ONGOING)
        .setSmallIcon(R.drawable.ic_call)
        .setStyle(
            NotificationCompat.CallStyle.forOngoingCall(
                Person.Builder().setName(getString(R.string.caller_default)).build(),
                PendingIntent.getService(
                    this,
                    3,
                    Intent(this, CallService::class.java).setAction(ACTION_HANGUP),
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                ),
            ),
        )
        .setContentText(getString(R.string.call_with_omp))
        .setContentIntent(
            PendingIntent.getActivity(
                this,
                4,
                Intent(this, MainActivity::class.java),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            ),
        )
        .setCategory(NotificationCompat.CATEGORY_CALL)
        .setOngoing(true)
        .setUsesChronometer(true)
        .setWhen(System.currentTimeMillis())
        .build()
}
