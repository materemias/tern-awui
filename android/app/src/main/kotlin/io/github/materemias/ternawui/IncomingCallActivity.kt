package io.github.materemias.ternawui

import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.KeyEvent
import android.view.View
import android.widget.Button
import android.widget.TextView
import androidx.core.content.ContextCompat

/** Full-screen ringing screen, shown over the lock screen. */
class IncomingCallActivity : Activity() {
    companion object {
        const val ACTION_ANSWER = "io.github.materemias.ternawui.ANSWER"
        private const val ENDED_LINGER_MS = 2000L
        private val VOLUME_KEYS = setOf(KeyEvent.KEYCODE_VOLUME_UP, KeyEvent.KEYCODE_VOLUME_DOWN, KeyEvent.KEYCODE_VOLUME_MUTE)
    }

    private var id: String? = null
    private var block = ""
    private var deadline = 0L
    private var answering = false
    private var over = false

    /** The volume key whose press muted the ring: its release is swallowed too. */
    private var mutingKey = KeyEvent.KEYCODE_UNKNOWN
    private val handler = Handler(Looper.getMainLooper())
    private lateinit var title: TextView
    private lateinit var reason: TextView
    private lateinit var status: TextView
    private lateinit var answer: Button
    private lateinit var decline: Button
    private lateinit var mute: Button
    private lateinit var desk: Button
    private lateinit var buttons: List<Button>

    private val ended = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (!answering && intent.getStringExtra(CallNotifier.EXTRA_ID) == id) finish()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setShowWhenLocked(true)
        setTurnScreenOn(true)
        setContentView(R.layout.activity_incoming)
        Ui.fitSystemBars(window, findViewById(R.id.root))
        title = findViewById(R.id.title)
        reason = findViewById(R.id.reason)
        status = findViewById(R.id.status)
        answer = findViewById(R.id.answer)
        decline = findViewById(R.id.decline)
        mute = findViewById(R.id.mute)
        desk = findViewById(R.id.desk)
        buttons = listOf(answer, decline, mute, desk)
        answer.setOnClickListener { answer() }
        decline.setOnClickListener { decline() }
        mute.setOnClickListener { mute() }
        desk.setOnClickListener { desk() }
        ContextCompat.registerReceiver(this, ended, IntentFilter(CallNotifier.ACTION_ENDED), ContextCompat.RECEIVER_NOT_EXPORTED)
        show(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        show(intent)
    }

    override fun onDestroy() {
        unregisterReceiver(ended)
        handler.removeCallbacksAndMessages(null)
        super.onDestroy()
    }

    /** A volume key mutes the ring, as on a phone call; once muted, the keys set the volume again. */
    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {
        if (keyCode in VOLUME_KEYS && mute()) {
            mutingKey = keyCode
            return true
        }
        return super.onKeyDown(keyCode, event)
    }

    override fun onKeyUp(keyCode: Int, event: KeyEvent): Boolean {
        if (keyCode == mutingKey) {
            mutingKey = KeyEvent.KEYCODE_UNKNOWN
            return true
        }
        return super.onKeyUp(keyCode, event)
    }

    private fun show(intent: Intent) {
        val callId = intent.getStringExtra(CallNotifier.EXTRA_ID) ?: return finish()
        if (callId != id) {
            id = callId
            answering = false
            over = false
            block = intent.getStringExtra(CallNotifier.EXTRA_BLOCK).orEmpty()
            title.text = intent.getStringExtra(CallNotifier.EXTRA_TITLE) ?: getString(R.string.caller_default)
            reason.text = intent.getStringExtra(CallNotifier.EXTRA_REASON).orEmpty()
            status.text = ""
            for (button in buttons) {
                button.visibility = View.VISIBLE
                button.isEnabled = true
            }
            decline.setText(R.string.decline)
            decline.setOnClickListener { decline() }
            showMuted(CallNotifier.isMuted(callId))
            handler.removeCallbacksAndMessages(null)
            deadline = intent.getLongExtra(CallNotifier.EXTRA_DEADLINE, 0)
            if (deadline > 0) {
                handler.postDelayed({ if (!answering) finish() }, deadline - System.currentTimeMillis() + ENDED_LINGER_MS)
            }
            load(callId)
        }
        if (intent.action == ACTION_ANSWER) answer()
    }

    private fun ringing() = !answering && !over

    private fun load(callId: String) {
        val app = applicationContext
        Http.async({ Calls.fetch(app, callId) }) { result ->
            val call = result.getOrNull() ?: return@async
            if (isDestroyed || callId != id) return@async
            title.text = Calls.title(this, call)
            reason.text = call.optString("reason")
            val state = call.optString("state")
            if (state != "ringing" && !answering) showEnded(state)
        }
    }

    private fun showEnded(state: String) {
        over = true
        status.text = when (state) {
            "answered" -> getString(R.string.call_state_answered)
            "declined" -> getString(R.string.call_state_declined)
            "desk" -> getString(R.string.call_state_desk)
            "cancelled" -> getString(R.string.call_state_cancelled)
            else -> getString(R.string.call_state_missed)
        }
        for (button in buttons) button.visibility = View.GONE
        handler.postDelayed({ finish() }, ENDED_LINGER_MS)
    }

    private fun showMuted(muted: Boolean) {
        mute.isEnabled = !muted
        mute.setText(if (muted) R.string.muted else R.string.mute)
    }

    /** Silences the ringtone and vibration; the call keeps ringing on screen until it is answered, declined or over. */
    private fun mute(): Boolean {
        val callId = id ?: return false
        if (!ringing()) return false
        val ring = CallNotifier.Ring(callId, block, deadline, title.text.toString(), reason.text.toString())
        if (!CallNotifier.mute(this, ring)) return false
        showMuted(true)
        return true
    }

    /** Answers on the lock screen too: the call opens in call-only mode, and the session after an unlock. */
    private fun answer() {
        val callId = id ?: return
        if (answering) return
        answering = true
        CallNotifier.silence(this, callId)
        status.text = getString(R.string.connecting)
        for (button in buttons) button.isEnabled = false
        val app = applicationContext
        Http.async({ Calls.answer(app, callId) }) { result ->
            if (isDestroyed) return@async
            result.onSuccess { answered ->
                val server = Prefs.server(this) ?: return@onSuccess finish()
                MainActivity.openCall(this, Calls.pageUrl(server, callId, answered.optString("block").ifEmpty { block }))
                finish()
            }.onFailure { error ->
                status.text = getString(R.string.answer_failed, error.message ?: error.javaClass.simpleName)
                for (button in listOf(answer, mute, desk)) button.visibility = View.GONE
                decline.isEnabled = true
                decline.setText(R.string.close)
                decline.setOnClickListener { finish() }
            }
        }
    }

    private fun decline() = end(Calls::decline)

    /** The user is at the computer: the server brings this session to the front in Tern and tells the agent. */
    private fun desk() = end(Calls::desk)

    private fun end(report: (Context, String) -> Unit) {
        val callId = id ?: return finish()
        CallNotifier.end(this, callId)
        val app = applicationContext
        Http.background { CallNotifier.report(app, callId, report) }
        finish()
    }
}
