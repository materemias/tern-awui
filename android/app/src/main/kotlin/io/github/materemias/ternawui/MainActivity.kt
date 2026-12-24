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
import android.util.Log
import android.util.Base64
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.TextView
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import androidx.annotation.RequiresApi
import androidx.core.content.IntentCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.lang.ref.WeakReference

/** The tern-awui web app in a WebView, with the native call bridge `window.TernAwuiAndroid`. */
class MainActivity : Activity() {
    companion object {
        const val EXTRA_URL = "url"
        /** A page of the server to show without reloading the app ([SessionNotifier]): only its `#` route is followed. */
        const val EXTRA_OPEN = "open"
        private const val SHARE_JS = "typeof window.ternAwuiShare === 'function' && window.ternAwuiShare()"
        /** What a share may hand the page, all images together: past it the rest are left out, as the bridge passes one string. */
        private const val SHARE_IMAGES_MAX = 10
        private const val SHARE_BYTES_MAX = 12 * 1024 * 1024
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
    /** The page's full screen (the call's pocket mode), shown over everything with the system bars hidden; null when off. */
    private var fullscreen: View? = null
    /** What another app shared, until the page takes it (`takeShare()`). */
    @Volatile
    private var share: Intent? = null
    /**
     * A notification's route tapped while the page's call is on: leaving the session would hang it up
     * (web/voice.tsx), so the app comes to the front on the call and follows the route once it ends.
     */
    private var pendingRoute: String? = null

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
        // Reopened from Recents, the activity gets its last intent again: an old share or notification is done.
        val fresh = (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) == 0
        if (fresh) keepShare(intent)
        web.loadUrl(url ?: openUrl(intent)?.takeIf { fresh } ?: saved)
        if (intent.action == ACTION_SETTINGS) openSettings()
        val app = applicationContext
        Http.background { Registration.register(app, saved) }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (intent.action == ACTION_SETTINGS) return openSettings()
        openUrl(intent)?.let { open ->
            val route = "#${Uri.parse(open).encodedFragment.orEmpty()}"
            if (callOn) pendingRoute = route else go(route)
            return
        }
        if (keepShare(intent)) {
            // During a call the share waits for its end: the picker would leave the session and hang up.
            if (!callOn) web.evaluateJavascript(SHARE_JS, null)
            return
        }
        callUrl(intent)?.let {
            errorPanel.visibility = View.GONE
            // The page's call ends with it; a new answer starts its own call-only mode, and the old call's route is dropped.
            pendingRoute = null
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

    /** As [callUrl], for a notification's page ([EXTRA_OPEN]). */
    private fun openUrl(intent: Intent): String? =
        intent.getStringExtra(EXTRA_OPEN)?.takeIf { Prefs.sameOrigin(Uri.parse(it), server) }

    /** Keeps what another app shared for the page; true when [intent] is a share. */
    private fun keepShare(intent: Intent): Boolean {
        if (intent.action != Intent.ACTION_SEND && intent.action != Intent.ACTION_SEND_MULTIPLE) return false
        share = intent
        return true
    }

    /** A share as the page takes it: `{ title, text, images: [{ type, data }] }`, each image base64. */
    private fun shareJson(intent: Intent): JSONObject {
        val uris = if (intent.action == Intent.ACTION_SEND_MULTIPLE) {
            IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
        } else {
            listOfNotNull(IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java))
        }
        val images = JSONArray()
        var left = SHARE_BYTES_MAX
        for (uri in uris.take(SHARE_IMAGES_MAX)) {
            val type = contentResolver.getType(uri)?.takeIf { it.startsWith("image/") } ?: continue
            val bytes = try {
                contentResolver.openInputStream(uri)?.use { readAtMost(it, left) }
            } catch (e: IOException) {
                Log.w(TAG, "could not read a shared image", e)
                null
            } catch (e: SecurityException) {
                Log.w(TAG, "no access to a shared image", e)
                null
            } ?: continue
            left -= bytes.size
            images.put(JSONObject().put("type", type).put("data", Base64.encodeToString(bytes, Base64.NO_WRAP)))
        }
        return JSONObject()
            .put("title", intent.getStringExtra(Intent.EXTRA_SUBJECT).orEmpty())
            .put("text", intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString().orEmpty())
            .put("images", images)
    }

    /** All of [input], or null when it holds more than [max] bytes. */
    private fun readAtMost(input: InputStream, max: Int): ByteArray? {
        val out = ByteArrayOutputStream()
        val buffer = ByteArray(64 * 1024)
        while (true) {
            val n = input.read(buffer)
            if (n < 0) return out.toByteArray()
            if (out.size() + n > max) return null
            out.write(buffer, 0, n)
        }
    }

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
        // WebView scales text by the system font size by default, which Chrome (the PWA) doesn't: keep the two alike.
        web.settings.textZoom = 100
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

            /**
             * The page's full screen (pocket mode during a call): WebView hands over the view to show, which
             * covers the app with the system bars hidden until the page leaves it.
             */
            override fun onShowCustomView(view: View, callback: CustomViewCallback) {
                if (fullscreen != null) return callback.onCustomViewHidden()
                fullscreen = view
                (window.decorView as ViewGroup).addView(view, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
                WindowCompat.getInsetsController(window, window.decorView).apply {
                    systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                    hide(WindowInsetsCompat.Type.systemBars())
                }
                if (Build.VERSION.SDK_INT >= 33) syncBack()
            }

            override fun onHideCustomView() {
                val view = fullscreen ?: return
                fullscreen = null
                (window.decorView as ViewGroup).removeView(view)
                WindowCompat.getInsetsController(window, window.decorView).show(WindowInsetsCompat.Type.systemBars())
                if (Build.VERSION.SDK_INT >= 33) syncBack()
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
        // As the page's screen wake lock, which WebView lacks: the call keeps the screen on.
        if (on) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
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
        if (state != "idle") return
        pendingRoute?.let {
            pendingRoute = null
            go(it)
        }
        if (share != null) web.evaluateJavascript(SHARE_JS, null)
    }

    /** Shows [route] (`#/b/<block>`) without reloading the page. */
    private fun go(route: String) = web.evaluateJavascript("location.hash = ${JSONObject.quote(route)}", null)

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
        // Full screen: an edge swipe shows the bars instead of leaving the session (and its call).
        if (callOnly || fullscreen != null) return
        if (web.canGoBack()) web.goBack() else moveTaskToBack(true)
    }

    /** Back steps through the page's history, and does nothing in call-only mode or full screen. */
    @RequiresApi(33)
    private fun syncBack() {
        val want = callOnly || fullscreen != null || web.canGoBack()
        val registered = backCallback as OnBackInvokedCallback?
        if (want == (registered != null)) return
        if (want) {
            val callback = OnBackInvokedCallback { if (!callOnly && fullscreen == null) web.goBack() }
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
        fileCallback?.onReceiveValue(pickedFiles(resultCode, data))
        fileCallback = null
    }

    /**
     * What the file chooser returned, null when nothing. A chooser that allows several files may return
     * them, even a single one (Android's photo picker), only as clip data, which `parseResult` ignores.
     */
    private fun pickedFiles(resultCode: Int, data: Intent?): Array<Uri>? {
        val clip = data?.clipData?.takeIf { resultCode == RESULT_OK }
        val uris = (0 until (clip?.itemCount ?: 0)).mapNotNull { clip?.getItemAt(it)?.uri }
        return if (uris.isEmpty()) WebChromeClient.FileChooserParams.parseResult(resultCode, data) else uris.toTypedArray()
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

        /** What another app shared, once ([shareJson]); null when nothing waits. */
        @JavascriptInterface
        fun takeShare(): String? {
            val intent = share ?: return null
            share = null
            return shareJson(intent).toString()
        }
    }
}
