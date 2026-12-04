package io.github.materemias.ternawui

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.net.Uri
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import org.json.JSONObject
import java.io.IOException

/** The ringing notification of an incoming call, and the server calls that answer or decline it. */
object CallNotifier {
    const val CHANNEL_INCOMING = "incoming_calls"
    const val CHANNEL_MUTED = "incoming_calls_muted"
    const val CHANNEL_ONGOING = "ongoing_call"
    const val ACTION_ENDED = "io.github.materemias.ternawui.CALL_ENDED"
    const val EXTRA_ID = "id"
    const val EXTRA_BLOCK = "block"
    const val EXTRA_DEADLINE = "deadline"
    const val EXTRA_TITLE = "title"
    const val EXTRA_REASON = "reason"
    private const val ID_RING = 1
    private const val ENDED_KEPT = 50
    private const val FETCH_RETRY_MS = 1_000L
    private const val FETCH_RETRY_FOR_MS = 5_000L
    private const val REPORT_ATTEMPTS = 3
    private const val REPORT_RETRY_FOR_MS = 10_000L

    /** Calls this process answered, declined or saw end, newest last: none of them may ring again. Lock it to use it. */
    private val ended = LinkedHashSet<String>()

    /** Calls the user muted, newest last: they keep ringing on screen without sound or vibration. Guarded by [ended]. */
    private val muted = LinkedHashSet<String>()

    /** What a ringing call shows, until [deadline] (epoch ms). */
    class Ring(val id: String, val block: String, val deadline: Long, val title: String, val reason: String)

    fun createChannels(ctx: Context) {
        val ring = NotificationChannel(
            CHANNEL_INCOMING,
            ctx.getString(R.string.channel_incoming),
            NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            setSound(
                RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE),
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build(),
            )
            enableVibration(true)
            vibrationPattern = longArrayOf(0, 1000, 1000)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        }
        val silent = NotificationChannel(
            CHANNEL_MUTED,
            ctx.getString(R.string.channel_incoming_muted),
            NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            setSound(null, null)
            enableVibration(false)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        }
        val ongoing = NotificationChannel(
            CHANNEL_ONGOING,
            ctx.getString(R.string.channel_ongoing),
            NotificationManager.IMPORTANCE_LOW,
        )
        ctx.getSystemService(NotificationManager::class.java).createNotificationChannels(listOf(ring, silent, ongoing))
    }

    /**
     * Blocking: asks the server about the call, then rings once with the session title and reason until
     * [deadline] (epoch ms) or the server's end of ringing, whichever is first. A fetch that reaches no server is
     * retried for up to 5 s, never past [deadline]; an HTTP error isn't. A call the server can't confirm as ringing
     * doesn't ring: it can't be answered anyway.
     * Only [mute] updates a sounding ring: Android stops the sound of a notification whose update doesn't alert.
     * A call already muted rings silently.
     */
    fun ring(ctx: Context, id: String, block: String, deadline: Long) {
        val giveUp = minOf(deadline, System.currentTimeMillis() + FETCH_RETRY_FOR_MS)
        var call: JSONObject? = null
        while (call == null) {
            if (synchronized(ended) { id in ended } || System.currentTimeMillis() >= giveUp) {
                Log.i(TAG, "call $id ended or timed out before it could be fetched; it does not ring")
                return
            }
            try {
                call = Calls.fetch(ctx, id)
            } catch (e: Http.Failure) {
                Log.w(TAG, "server refused call $id (HTTP ${e.status}); it does not ring", e)
                return
            } catch (e: IOException) {
                Log.w(TAG, "could not fetch call $id; retrying", e)
                Thread.sleep(FETCH_RETRY_MS)
            }
        }
        val state = call.optString("state")
        val until = call.optLong("ringUntil", deadline).coerceAtMost(deadline)
        if (state != "ringing" || until <= System.currentTimeMillis()) {
            Log.i(TAG, "call $id is $state, ringing until $until; it does not ring")
            return
        }
        post(ctx, Ring(id, block, until, Calls.title(ctx, call), call.optString("reason")))
    }

    /**
     * Stops the ringtone and vibration of [ring] and keeps it ringing on screen until its deadline: the notification
     * moves to the silent channel, an update that removes the sound and vibration Android is playing for it.
     */
    fun mute(ctx: Context, ring: Ring): Boolean {
        if (ring.deadline <= System.currentTimeMillis()) return false
        synchronized(ended) {
            if (ring.id in ended || !muted.add(ring.id)) return false
            if (muted.size > ENDED_KEPT) muted.remove(muted.first())
        }
        post(ctx, ring)
        return true
    }

    fun isMuted(id: String) = synchronized(ended) { id in muted }

    /**
     * Blocking: tells the server the user ended [id] with [report], trying up to 3 times within about 10 s
     * while no server answers; an HTTP error ends it.
     */
    fun report(ctx: Context, id: String, report: (Context, String) -> Unit) {
        val giveUp = System.currentTimeMillis() + REPORT_RETRY_FOR_MS
        for (attempt in 1..REPORT_ATTEMPTS) {
            try {
                return report(ctx, id)
            } catch (e: Http.Failure) {
                throw e
            } catch (e: IOException) {
                if (attempt == REPORT_ATTEMPTS || System.currentTimeMillis() + FETCH_RETRY_MS >= giveUp) throw e
                Log.w(TAG, "could not report call $id; retrying", e)
                Thread.sleep(FETCH_RETRY_MS)
            }
        }
    }

    /** Stops the ringing and tells an open [IncomingCallActivity] the call is over. */
    fun end(ctx: Context, id: String) {
        silence(ctx, id)
        ctx.sendBroadcast(Intent(ACTION_ENDED).setPackage(ctx.packageName).putExtra(EXTRA_ID, id))
    }

    /** Stops the ringing for good: a [ring] of [id] still fetching never posts. */
    fun silence(ctx: Context, id: String) = synchronized(ended) {
        ended.remove(id)
        ended.add(id)
        if (ended.size > ENDED_KEPT) ended.remove(ended.first())
        muted.remove(id)
        NotificationManagerCompat.from(ctx).cancel(id, ID_RING)
    }

    private fun post(ctx: Context, ring: Ring) {
        val id = ring.id
        val nm = NotificationManagerCompat.from(ctx)
        if (!nm.areNotificationsEnabled()) {
            Log.w(TAG, "notifications are off; call $id cannot ring")
            return
        }
        val caller = Person.Builder().setName(ring.title).setImportant(true).build()
        val full = incoming(ctx, 0, ring, null)
        val answer = incoming(ctx, 1, ring, IncomingCallActivity.ACTION_ANSWER)
        val decline = action(ctx, 2, id, CallActionReceiver.ACTION_DECLINE)
        val desk = NotificationCompat.Action.Builder(
            R.drawable.ic_desktop,
            ctx.getString(R.string.desk_short),
            action(ctx, 3, id, CallActionReceiver.ACTION_DESK),
        ).build()
        synchronized(ended) {
            if (id in ended) {
                Log.i(TAG, "call $id ended while it was fetched; it does not ring")
                return
            }
            val silent = id in muted
            val notification = NotificationCompat.Builder(ctx, if (silent) CHANNEL_MUTED else CHANNEL_INCOMING)
                .setSmallIcon(R.drawable.ic_call)
                .setStyle(NotificationCompat.CallStyle.forIncomingCall(caller, decline, answer))
                .addAction(desk)
                .setContentText(ring.reason.ifBlank { ctx.getString(R.string.incoming_label) })
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setPriority(NotificationCompat.PRIORITY_MAX)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setFullScreenIntent(full, true)
                .setContentIntent(full)
                .setOngoing(true)
                .setOnlyAlertOnce(silent)
                .setTimeoutAfter((ring.deadline - System.currentTimeMillis()).coerceAtLeast(1))
                .build()
            if (!silent) notification.flags = notification.flags or Notification.FLAG_INSISTENT
            try {
                nm.notify(id, ID_RING, notification)
            } catch (e: SecurityException) {
                Log.w(TAG, "notification permission missing", e)
            }
        }
    }

    /** The intents of every call differ by [Intent.setIdentifier], so each ringing call's buttons act on that call. */
    private fun incoming(ctx: Context, code: Int, ring: Ring, action: String?): PendingIntent {
        val intent = Intent(ctx, IncomingCallActivity::class.java)
            .setAction(action)
            .setIdentifier(ring.id)
            .putExtra(EXTRA_ID, ring.id)
            .putExtra(EXTRA_BLOCK, ring.block)
            .putExtra(EXTRA_DEADLINE, ring.deadline)
            .putExtra(EXTRA_TITLE, ring.title)
            .putExtra(EXTRA_REASON, ring.reason)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        return PendingIntent.getActivity(ctx, code, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    private fun action(ctx: Context, code: Int, id: String, action: String): PendingIntent {
        val intent = Intent(ctx, CallActionReceiver::class.java).setAction(action).setIdentifier(id).putExtra(EXTRA_ID, id)
        return PendingIntent.getBroadcast(ctx, code, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }
}

/** `/api/call/<id>` endpoints. Every function blocks. */
object Calls {
    private const val FETCH_TIMEOUT_MS = 4_000
    private const val ACTION_TIMEOUT_MS = 4_000

    private fun path(id: String) = "api/call/" + Uri.encode(id)

    fun fetch(ctx: Context, id: String): JSONObject = Http.get(ctx, path(id), FETCH_TIMEOUT_MS)

    fun answer(ctx: Context, id: String): JSONObject = Http.post(ctx, path(id) + "/answer")

    fun decline(ctx: Context, id: String) {
        Http.post(ctx, path(id) + "/decline", timeoutMs = ACTION_TIMEOUT_MS)
    }

    /** The user is at the desk: the server brings the call's session to the front in Tern and tells the agent. */
    fun desk(ctx: Context, id: String) {
        Http.post(ctx, path(id) + "/desk", timeoutMs = ACTION_TIMEOUT_MS)
    }

    fun title(ctx: Context, call: JSONObject) =
        call.optString("title").takeIf { it.isNotBlank() } ?: ctx.getString(R.string.caller_default)

    /** The web app opens the session of [block] showing only its call, and starts the voice call of [id] on its own. */
    fun pageUrl(server: String, id: String, block: String): String =
        Uri.parse(server).buildUpon()
            .appendQueryParameter("call", id)
            .appendQueryParameter("callonly", "1")
            .encodedFragment("/b/" + Uri.encode(block))
            .build()
            .toString()
}
