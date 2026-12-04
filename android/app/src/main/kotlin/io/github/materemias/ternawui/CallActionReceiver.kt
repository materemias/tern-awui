package io.github.materemias.ternawui

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** The Decline and At my desk buttons of the ringing notification: they end the ring here, then tell the server. */
class CallActionReceiver : BroadcastReceiver() {
    companion object {
        const val ACTION_DECLINE = "io.github.materemias.ternawui.DECLINE"
        const val ACTION_DESK = "io.github.materemias.ternawui.DESK"
    }

    override fun onReceive(context: Context, intent: Intent) {
        val id = intent.getStringExtra(CallNotifier.EXTRA_ID) ?: return
        val report: (Context, String) -> Unit = when (intent.action) {
            ACTION_DECLINE -> Calls::decline
            ACTION_DESK -> Calls::desk
            else -> return
        }
        CallNotifier.end(context, id)
        val app = context.applicationContext
        val pending = goAsync()
        Http.background {
            try {
                report(app, id)
            } finally {
                pending.finish()
            }
        }
    }
}
