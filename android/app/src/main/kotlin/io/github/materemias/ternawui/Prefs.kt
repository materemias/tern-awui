package io.github.materemias.ternawui

import android.content.Context
import android.net.Uri
import org.json.JSONException
import org.json.JSONObject

object Prefs {
    private const val SERVER = "server"
    private const val FIREBASE = "firebase"

    private fun prefs(ctx: Context) = ctx.getSharedPreferences("call", Context.MODE_PRIVATE)

    fun server(ctx: Context): String? = prefs(ctx).getString(SERVER, null)

    fun setServer(ctx: Context, url: String) = prefs(ctx).edit().putString(SERVER, url).apply()

    fun firebase(ctx: Context): JSONObject? {
        val raw = prefs(ctx).getString(FIREBASE, null) ?: return null
        return try {
            JSONObject(raw)
        } catch (_: JSONException) {
            null
        }
    }

    fun clearFirebase(ctx: Context) = prefs(ctx).edit().remove(FIREBASE).apply()

    fun setFirebase(ctx: Context, options: JSONObject) =
        prefs(ctx).edit().putString(FIREBASE, options.toString()).apply()

    /** `my-desktop.tailnet.ts.net:4380` → `https://my-desktop.tailnet.ts.net:4380/`; null unless https with a host. */
    fun normalizeServer(input: String): String? {
        var text = input.trim()
        if (text.isEmpty()) return null
        if (!text.contains("://")) text = "https://$text"
        val uri = Uri.parse(text)
        if (uri.scheme?.lowercase() != "https" || uri.host.isNullOrEmpty()) return null
        val clean = uri.buildUpon().query(null).fragment(null).build().toString()
        return if (clean.endsWith("/")) clean else "$clean/"
    }

    fun sameOrigin(a: Uri?, b: Uri): Boolean {
        if (a == null) return false
        return a.scheme.equals(b.scheme, ignoreCase = true) &&
            a.host.equals(b.host, ignoreCase = true) &&
            port(a) == port(b)
    }

    private fun port(uri: Uri): Int = when {
        uri.port != -1 -> uri.port
        uri.scheme.equals("https", ignoreCase = true) -> 443
        else -> 80
    }
}
