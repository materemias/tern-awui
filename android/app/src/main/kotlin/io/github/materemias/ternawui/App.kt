package io.github.materemias.ternawui

import android.app.Application

class App : Application() {
    override fun onCreate() {
        super.onCreate()
        CallNotifier.createChannels(this)
        SessionNotifier.createChannel(this)
        Prefs.firebase(this)?.let { Registration.applyStored(this, it) }
    }
}

const val TAG = "TernAwuiCall"
