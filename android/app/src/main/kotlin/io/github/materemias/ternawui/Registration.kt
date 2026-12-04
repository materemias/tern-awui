package io.github.materemias.ternawui

import android.content.Context
import android.os.Build
import android.provider.Settings
import android.util.Log
import com.google.android.gms.tasks.Tasks
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.messaging.FirebaseMessaging
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/** Firebase runs on options fetched from the server (`GET /api/call/firebase`), not on a bundled google-services.json. */
object Registration {
    /** Blocking: fetches Firebase options from [base], gets the FCM token and registers this phone there. */
    fun register(ctx: Context, base: String) {
        val options = Http.get(base, "api/call/firebase")
        applyFirebase(ctx, options)
        Prefs.setFirebase(ctx, options)
        @Suppress("DEPRECATION")
        val token = Tasks.await(FirebaseMessaging.getInstance().token, 30, TimeUnit.SECONDS)
        sendToken(ctx, base, token)
    }

    fun sendToken(ctx: Context, base: String, token: String) {
        Http.post(base, "api/call/devices", JSONObject().put("token", token).put("name", deviceName(ctx)))
    }

    /** Options saved by an earlier [register]; bad ones are dropped so the next registration replaces them. */
    fun applyStored(ctx: Context, json: JSONObject) {
        try {
            applyFirebase(ctx, json)
        } catch (e: Exception) {
            Log.w(TAG, "stored Firebase options are unusable; cleared", e)
            Prefs.clearFirebase(ctx)
        }
    }

    @Synchronized
    fun applyFirebase(ctx: Context, json: JSONObject) {
        val options = FirebaseOptions.Builder()
            .setProjectId(json.getString("projectId"))
            .setApplicationId(json.getString("appId"))
            .setApiKey(json.getString("apiKey"))
            .setGcmSenderId(json.getString("senderId"))
            .build()
        val current = FirebaseApp.getApps(ctx).firstOrNull { it.name == FirebaseApp.DEFAULT_APP_NAME }
        if (current != null) {
            if (current.options == options) return
            current.delete()
        }
        FirebaseApp.initializeApp(ctx, options)
    }

    private fun deviceName(ctx: Context): String {
        val name = Settings.Global.getString(ctx.contentResolver, Settings.Global.DEVICE_NAME)
        return (name?.takeIf { it.isNotBlank() } ?: "${Build.MANUFACTURER} ${Build.MODEL}").take(80)
    }
}
