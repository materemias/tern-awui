package io.github.materemias.ternawui

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.NotificationManager
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.EditText
import android.widget.TextView

/** Server address, phone registration, then the permissions a call needs: one step after the other. */
class SetupActivity : Activity() {
    companion object {
        private const val REQ_PERMISSIONS = 1
        private const val REQ_SETTINGS = 2
    }

    private lateinit var url: EditText
    private lateinit var connect: Button
    private lateinit var status: TextView
    private var step = 0

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_setup)
        Ui.fitSystemBars(window, findViewById(R.id.root))
        url = findViewById(R.id.url)
        connect = findViewById(R.id.connect)
        status = findViewById(R.id.status)
        Prefs.server(this)?.let { url.setText(it) }
        connect.setOnClickListener { connect() }
        url.setOnEditorActionListener { _, action, _ ->
            (action == EditorInfo.IME_ACTION_GO).also { if (it) connect() }
        }
    }

    private fun connect() {
        val base = Prefs.normalizeServer(url.text.toString())
        if (base == null) {
            status.setText(R.string.setup_bad_url)
            return
        }
        connect.isEnabled = false
        status.setText(R.string.setup_connecting)
        val app = applicationContext
        Http.async({ Registration.register(app, base) }) { result ->
            if (isDestroyed) return@async
            result.onSuccess {
                Prefs.setServer(this, base)
                step = 0
                nextStep()
            }.onFailure { error ->
                connect.isEnabled = true
                status.text = getString(R.string.setup_failed, error.message ?: error.javaClass.simpleName)
            }
        }
    }

    @SuppressLint("BatteryLife")
    private fun nextStep() {
        when (step++) {
            0 -> {
                val missing = runtimePermissions().filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
                if (missing.isEmpty()) nextStep() else requestPermissions(missing.toTypedArray(), REQ_PERMISSIONS)
            }
            1 -> {
                val notifications = getSystemService(NotificationManager::class.java)
                if (Build.VERSION.SDK_INT >= 34 && !notifications.canUseFullScreenIntent()) {
                    openSettings(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT)
                } else {
                    nextStep()
                }
            }
            2 -> {
                val power = getSystemService(PowerManager::class.java)
                if (!power.isIgnoringBatteryOptimizations(packageName)) {
                    openSettings(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)
                } else {
                    nextStep()
                }
            }
            else -> {
                startActivity(
                    Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK),
                )
                finish()
            }
        }
    }

    private fun runtimePermissions() = buildList {
        if (Build.VERSION.SDK_INT >= 33) add(Manifest.permission.POST_NOTIFICATIONS)
        add(Manifest.permission.RECORD_AUDIO)
        if (Build.VERSION.SDK_INT >= 31) add(Manifest.permission.BLUETOOTH_CONNECT)
    }

    private fun openSettings(action: String) {
        try {
            @Suppress("DEPRECATION")
            startActivityForResult(Intent(action, Uri.parse("package:$packageName")), REQ_SETTINGS)
        } catch (_: ActivityNotFoundException) {
            nextStep()
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        if (requestCode == REQ_PERMISSIONS) nextStep()
    }

    @Deprecated("Activity result API needs AndroidX Activity")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == REQ_SETTINGS) nextStep() else super.onActivityResult(requestCode, resultCode, data)
    }
}
