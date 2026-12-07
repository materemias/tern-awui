package io.github.materemias.ternawui

import android.util.Log
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import java.io.IOException

class CallMessagingService : FirebaseMessagingService() {
    override fun onMessageReceived(message: RemoteMessage) {
        val data = message.data
        when (data["type"]) {
            "notify" -> return SessionNotifier.show(this, data["tag"] ?: return, data["title"].orEmpty(), data["body"].orEmpty(), data["url"] ?: "/")
            "notify-end" -> return SessionNotifier.drop(this, data["tag"] ?: return)
        }
        val id = data["id"] ?: return
        when (data["type"]) {
            "call" -> {
                val block = data["block"] ?: return
                val seconds = data["ringSeconds"]?.toIntOrNull()?.coerceIn(10, 180) ?: 45
                val now = System.currentTimeMillis()
                val latest = now + seconds * 1000L
                val deadline = data["ringUntil"]?.toLongOrNull()?.coerceAtMost(latest) ?: latest
                if (deadline > now) CallNotifier.ring(this, id, block, deadline)
                else Log.i(TAG, "call $id arrived after its ring ended")
            }
            "call-end" -> CallNotifier.end(this, id)
            "missed" -> CallNotifier.missed(this, id)
            "missed-end" -> CallNotifier.dropMissed(this, id)
        }
    }

    @Suppress("OVERRIDE_DEPRECATION")
    override fun onNewToken(token: String) {
        val base = Prefs.server(this) ?: return
        try {
            Registration.sendToken(this, base, token)
        } catch (e: IOException) {
            Log.w(TAG, "could not register the new FCM token", e)
        }
    }
}
