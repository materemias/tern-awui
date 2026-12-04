package io.github.materemias.ternawui

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Log
import org.json.JSONException
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

/** Blocking JSON calls to the tern-awui server; run them through [background] or [async]. */
object Http {
    private const val TIMEOUT_MS = 10_000
    private val pool = Executors.newCachedThreadPool()
    private val main = Handler(Looper.getMainLooper())

    class Failure(val status: Int, message: String) : IOException(message)

    fun background(work: () -> Unit) {
        pool.execute {
            try {
                work()
            } catch (e: Exception) {
                Log.w(TAG, "background request failed", e)
            }
        }
    }

    /** Runs [work] off the main thread and hands its result to [done] on the main thread. */
    fun <T> async(work: () -> T, done: (Result<T>) -> Unit) {
        pool.execute {
            val result = runCatching(work)
            main.post { done(result) }
        }
    }

    fun get(ctx: Context, path: String, timeoutMs: Int = TIMEOUT_MS) = request(server(ctx), "GET", path, null, timeoutMs)

    fun post(ctx: Context, path: String, body: JSONObject = JSONObject(), timeoutMs: Int = TIMEOUT_MS) =
        request(server(ctx), "POST", path, body, timeoutMs)

    fun get(base: String, path: String) = request(base, "GET", path, null)

    fun post(base: String, path: String, body: JSONObject) = request(base, "POST", path, body)

    private fun server(ctx: Context) = Prefs.server(ctx) ?: throw IOException("no server set")

    private fun request(base: String, method: String, path: String, body: JSONObject?, timeoutMs: Int = TIMEOUT_MS): JSONObject {
        val conn = URL(URL(base), path).openConnection() as HttpURLConnection
        try {
            conn.connectTimeout = timeoutMs
            conn.readTimeout = timeoutMs
            conn.requestMethod = method
            conn.setRequestProperty("x-tern-mobile", "1")
            conn.setRequestProperty("accept", "application/json")
            if (body != null) {
                conn.doOutput = true
                conn.setRequestProperty("content-type", "application/json")
                conn.outputStream.use { it.write(body.toString().toByteArray()) }
            }
            val status = conn.responseCode
            val ok = status in 200..299
            val text = (if (ok) conn.inputStream else conn.errorStream)?.bufferedReader()?.use { it.readText() }.orEmpty()
            val json = try {
                if (text.isBlank()) JSONObject() else JSONObject(text)
            } catch (_: JSONException) {
                if (ok) throw IOException("not a tern-awui server (HTTP $status)")
                JSONObject()
            }
            if (!ok) throw Failure(status, json.optString("error").ifEmpty { "HTTP $status" })
            return json
        } finally {
            conn.disconnect()
        }
    }
}
