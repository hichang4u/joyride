package inc.`fun`.joyride.skydive

import inc.`fun`.joyride.R

/** Starts with recording disabled. Connection and user actions are ordered on the main thread. */
internal class SessionMicrophone(
    private val record: (Boolean, () -> Unit) -> Unit,
    private val status: (Int) -> Unit
) {
    @Volatile var muted = false
        private set
    private var connected = false

    fun connect() {
        if (connected) return
        connected = true
        if (muted) status(R.string.microphone_muted) else applyMute(false)
    }

    fun mute(value: Boolean) {
        if (muted == value) return
        muted = value
        if (connected) applyMute(value)
        else status(if (value) R.string.connecting_muted else R.string.connecting)
    }

    private fun applyMute(value: Boolean) {
        record(!value) {
            if (muted == value) status(if (value) R.string.microphone_muted else R.string.listening)
        }
    }
}
