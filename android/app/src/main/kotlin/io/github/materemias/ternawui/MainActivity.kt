package io.github.materemias.ternawui

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.KeyguardManager
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.TextView
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import androidx.annotation.RequiresApi
import java.lang.ref.WeakReference

/** The tern-awui web app in a WebView, with the native call bridge `window.TernAwuiAndroid`. */
class MainActivity : Activity() {
    companion object {
        const val EXTRA_URL = "url"
        const val ACTION_SETTINGS = "io.github.materemias.ternawui.SETTINGS"
        private const val REQ_MIC = 1
        private const val REQ_FILE = 2
        private const val HANGUP_JS =
            "typeof window.ternAwuiHangup === 'function' ? (window.ternAwuiHangup(), true) : false"
        private const val UNLOCKED_JS = "typeof window.ternAwuiUnlocked === 'function' && window.ternAwuiUnlocked()"

        /** The page that owns the voice call; main thread only. */
        var current: WeakReference<MainActivity>? = null
            private set

        /** The call page [openCall] is opening; only it may show over the lock screen. Main thread only. */
        private var lockScreenCall: String? = null

        /** Opens [url] (a [Calls.pageUrl] of an answered call) in call-only mode, over the lock screen if it is locked. */
        fun openCall(ctx: Context, url: String) {
            lockScreenCall = url
            ctx.startActivity(Intent(ctx, MainActivity::class.java).putExtra(EXTRA_URL, url).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }
    }

    private lateinit var web: WebView
    private lateinit var errorPanel: View
    private lateinit var errorText: TextView
    private lateinit var server: Uri
    private var callOn = false

    /** Call-only mode: the page shows just the answered call, over the lock screen until Open session unlocks it. */
    private var callOnly = false
    /** The page's call reached "on": only its end leaves call-only mode, so a failed start keeps its error on screen. */
    private var callConnected = false
    private var pendingMic: PermissionRequest? = null
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var backCallback: Any? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val saved = Prefs.server(this)
        if (saved == null) {
            startActivity(Intent(this, SetupActivity::class.java))
            finish()
            return
        }
        server = Uri.parse(saved)
        setContentView(R.layout.activity_main)
        Ui.fitSystemBars(window, findViewById(R.id.root))
        web = findViewById(R.id.web)
        errorPanel = findViewById(R.id.error_panel)
        errorText = findViewById(R.id.error_text)
        findViewById<View>(R.id.retry).setOnClickListener {
            errorPanel.visibility = View.GONE
            web.loadUrl(web.url ?: saved)
        }
        findViewById<View>(R.id.change_server).setOnClickListener { openSettings() }
        setUpWebView()
        current = WeakReference(this)
        val url = callUrl(intent)
        if (url != null) takeCall(url)
        web.loadUrl(url ?: saved)
        if (intent.action == ACTION_SETTINGS) openSettings()
        val app = applicationContext
        Http.background { Registration.register(app, saved) }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (intent.action == ACTION_SETTINGS) return openSettings()
        callUrl(intent)?.let {
            errorPanel.visibility = View.GONE
            // The page's call ends with it; a new answer starts its own call-only mode.
            setCallOnly(false)
            setCallOn(false)
            takeCall(it)
            web.loadUrl(it)
        }
    }

    override fun onDestroy() {
        if (current?.get() === this) current = null
        if (::web.isInitialized) {
            callOnly = false
            setCallOn(false)
            pendingMic?.deny()
            fileCallback?.onReceiveValue(null)
            web.destroy()
        }
        super.onDestroy()
    }

    /** Only links into the configured server open here; another app may start this exported activity. */
    private fun callUrl(intent: Intent): String? =
        intent.getStringExtra(EXTRA_URL)?.takeIf { Prefs.sameOrigin(Uri.parse(it), server) }

    /** [url] is the call [openCall] opened: it starts in call-only mode. */
    private fun takeCall(url: String) {
        if (url != lockScreenCall) return
        lockScreenCall = null
        setCallOnly(true)
    }

    private fun setCallOnly(on: Boolean) {
        if (on == callOnly) return
        callOnly = on
        setShowWhenLocked(on)
        setTurnScreenOn(on)
        if (Build.VERSION.SDK_INT >= 33) syncBack()
    }

    /** Open session: unlocks the phone (at once when it isn't locked), then the page leaves call-only mode. */
    private fun unlock() {
        val keyguard = getSystemService(KeyguardManager::class.java)
        if (!keyguard.isKeyguardLocked) return unlocked()
        keyguard.requestDismissKeyguard(this, object : KeyguardManager.KeyguardDismissCallback() {
            override fun onDismissSucceeded() = unlocked()
        })
    }

    private fun unlocked() {
        if (isDestroyed) return
        setCallOnly(false)
        web.evaluateJavascript(UNLOCKED_JS, null)
    }

    private fun openSettings() = startActivity(Intent(this, SetupActivity::class.java))

    @SuppressLint("SetJavaScriptEnabled")
    private fun setUpWebView() {
        web.settings.javaScriptEnabled = true
        web.settings.domStorageEnabled = true
        web.settings.mediaPlaybackRequiresUserGesture = false
        web.addJavascriptInterface(Bridge(), "TernAwuiAndroid")
        web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (Prefs.sameOrigin(request.url, server)) return false
                try {
                    startActivity(Intent(Intent.ACTION_VIEW, request.url))
                } catch (_: ActivityNotFoundException) {
                }
                return true
            }

            override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) = setCallOn(false)

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame) showError(error.description.toString())
            }

            override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
                if (request.isForMainFrame) showError("HTTP ${response.statusCode} ${response.reasonPhrase.orEmpty()}")
            }

            override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
                if (Build.VERSION.SDK_INT >= 33) syncBack()
            }
        }
        web.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest) {
                val audio = PermissionRequest.RESOURCE_AUDIO_CAPTURE
                if (!Prefs.sameOrigin(request.origin, server) || audio !in request.resources) return request.deny()
                if (micGranted()) return request.grant(arrayOf(audio))
                pendingMic?.deny()
                pendingMic = request
                requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), REQ_MIC)
            }

            override fun onPermissionRequestCanceled(request: PermissionRequest) {
                if (pendingMic === request) pendingMic = null
            }

            override fun onShowFileChooser(
                view: WebView,
                callback: ValueCallback<Array<Uri>>,
                params: FileChooserParams,
            ): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = callback
                return try {
                    startActivityForResult(params.createIntent(), REQ_FILE)
                    true
                } catch (_: ActivityNotFoundException) {
                    fileCallback = null
                    false
                }
            }
        }
    }

    private fun showError(message: String) {
        errorText.text = getString(R.string.load_failed, server.host, message)
        errorPanel.visibility = View.VISIBLE
    }

    private fun micGranted() = checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    /**
     * The foreground service holds the microphone and audio routing while the page's voice call is on.
     * A call answered on the lock screen leaves nothing over it once it ends.
     */
    private fun setCallOn(on: Boolean) {
        if (on == callOn) return
        callOn = on
        if (on) {
            if (micGranted()) CallService.start(this)
            return
        }
        CallService.stop()
        val connected = callConnected
        callConnected = false
        if (callOnly && connected) {
            close()
        }
    }

    private fun setCallState(state: String) {
        if (state == "on") callConnected = true
        setCallOn(state != "idle")
    }

    /** Leaves call-only mode in the activity and the page, so the launcher reopens on the session. */
    private fun close() {
        setCallOnly(false)
        web.evaluateJavascript(UNLOCKED_JS, null)
        moveTaskToBack(true)
    }

    /** The ongoing-call notification's Hang up; with no call left on the page, the service ends anyway. */
    fun hangUp() {
        web.evaluateJavascript(HANGUP_JS) { result ->
            if (result == "true") return@evaluateJavascript
            setCallOn(false)
            CallService.stop()
        }
    }

    @SuppressLint("GestureBackNavigation")
    @Deprecated("Replaced by OnBackInvokedDispatcher on API 33+")
    override fun onBackPressed() {
        if (callOnly) return
        if (web.canGoBack()) web.goBack() else moveTaskToBack(true)
    }

    /** Back steps through the page's history, and does nothing in call-only mode, which has nowhere to go. */
    @RequiresApi(33)
    private fun syncBack() {
        val want = callOnly || web.canGoBack()
        val registered = backCallback as OnBackInvokedCallback?
        if (want == (registered != null)) return
        if (want) {
            val callback = OnBackInvokedCallback { if (!callOnly) web.goBack() }
            backCallback = callback
            onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, callback)
        } else {
            onBackInvokedDispatcher.unregisterOnBackInvokedCallback(registered!!)
            backCallback = null
        }
    }

    @Deprecated("Activity result API needs AndroidX Activity")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode != REQ_FILE) return super.onActivityResult(requestCode, resultCode, data)
        fileCallback?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data))
        fileCallback = null
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        if (requestCode != REQ_MIC) return
        val granted = grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED
        pendingMic?.let { if (granted) it.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) else it.deny() }
        pendingMic = null
        if (granted && callOn) CallService.start(this)
    }

    /** `window.TernAwuiAndroid`; its methods run on the WebView's JavaBridge thread. */
    private inner class Bridge {
        @JavascriptInterface
        fun callState(state: String) = runOnUiThread { setCallState(state) }

        @JavascriptInterface
        fun close() = runOnUiThread { this@MainActivity.close() }

        @JavascriptInterface
        fun setSpeaker(on: Boolean) = CallService.setSpeaker(on)

        @JavascriptInterface
        fun isSpeaker(): Boolean = CallService.speaker

        @JavascriptInterface
        fun unlock() = runOnUiThread { this@MainActivity.unlock() }

        @JavascriptInterface
        fun beep() = CallService.beep()
    }
}
