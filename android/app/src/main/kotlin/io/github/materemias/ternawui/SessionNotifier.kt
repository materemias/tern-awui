package io.github.materemias.ternawui

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat

/**
 * The notifications the PWA gets over Web Push, which the app's WebView can't take: a session finished
 * or waits on the user. The server sends them over FCM (`notify`); one per tag, a newer one replacing it.
 */
object SessionNotifier {
    const val CHANNEL = "sessions"
    private const val ID = 3

    fun createChannel(ctx: Context) {
        val channel = NotificationChannel(CHANNEL, ctx.getString(R.string.channel_sessions), NotificationManager.IMPORTANCE_HIGH)
            .apply { lockscreenVisibility = Notification.VISIBILITY_PRIVATE }
        ctx.getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
    }

    /** Shows [title] and [body]; a tap opens [path] (a page of the server, `/#/b/<block>`) in the app. */
    fun show(ctx: Context, tag: String, title: String, body: String, path: String) {
        val server = Prefs.server(ctx) ?: return
        val nm = NotificationManagerCompat.from(ctx)
        if (!nm.areNotificationsEnabled()) {
            Log.w(TAG, "notifications are off; a session's update cannot show")
            return
        }
        val url = Uri.parse(server).buildUpon().encodedQuery(null)
            .encodedFragment(Uri.parse(path).encodedFragment)
            .build().toString()
        val open = Intent(ctx, MainActivity::class.java)
            .setIdentifier(tag)
            .putExtra(MainActivity.EXTRA_OPEN, url)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val notification = NotificationCompat.Builder(ctx, CHANNEL)
            .setSmallIcon(R.drawable.ic_launcher_monochrome)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setContentIntent(PendingIntent.getActivity(ctx, 0, open, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE))
            .setAutoCancel(true)
            .build()
        try {
            nm.notify(tag, ID, notification)
        } catch (e: SecurityException) {
            Log.w(TAG, "notification permission missing", e)
        }
    }

    /** Takes the notification tagged [tag] away: its session's update was seen. */
    fun drop(ctx: Context, tag: String) = NotificationManagerCompat.from(ctx).cancel(tag, ID)
}
