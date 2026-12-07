package io.github.materemias.ternawui

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * The Decline and At my desk buttons of the ringing notification, and Dismiss on a missed call's: they end
 * the ring or take the notification away here, then tell the server.
 */
class CallActionReceiver : BroadcastReceiver() {
    companion object {
        const val ACTION_DECLINE = "io.github.materemias.ternawui.DECLINE"
        const val ACTION_DESK = "io.github.materemias.ternawui.DESK"
        const val ACTION_DISMISS = "io.github.materemias.ternawui.DISMISS"
    }

    override fun onReceive(context: Context, intent: Intent) {
        val id = intent.getStringExtra(CallNotifier.EXTRA_ID) ?: return
        val report: (Context, String) -> Unit = when (intent.action) {
            ACTION_DECLINE -> Calls::decline
            ACTION_DESK -> Calls::desk
            ACTION_DISMISS -> Calls::dismiss
            else -> return
        }
        if (intent.action == ACTION_DISMISS) CallNotifier.dropMissed(context, id) else CallNotifier.end(context, id)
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
