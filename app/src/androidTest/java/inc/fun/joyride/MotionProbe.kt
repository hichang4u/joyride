package inc.`fun`.joyride.skydive

import android.graphics.Color
import android.graphics.Paint
import android.util.Log
import android.view.Surface
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeout
import org.webrtc.*
import java.util.Locale
import java.util.concurrent.atomic.AtomicLongArray

/** A local moving screen. Time samples include rendering, WebRTC, H.264 and decoding.
 * A small binary frame number survives H.264 and avoids mixing sender/receiver clocks. */
internal class MotionProbe {
    private val draws = AtomicLongArray(4096)
    private val decoded = mutableListOf<Long>()
    private val age = mutableListOf<Long>()
    private var counter = 0
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { textSize = 24f }
    private val rows = List(100) { "Row $it    Wednesday, December ${it % 30 + 1}" }

    @Synchronized fun received(frame: VideoFrame) {
        val now = System.nanoTime()
        decoded.add(now)
        if (decoded.size % 4 != 1) return
        val yuv = frame.buffer.toI420() ?: return
        try {
            val y = yuv.dataY
            var id = 0
            for (bit in 0..11) {
                val at = yuv.strideY * 12 + bit * 32 + 16
                if ((y.get(at).toInt() and 255) > 128) id = id or (1 shl bit)
            }
            val start = draws.get(id)
            if (start > 0 && now >= start) age.add(now - start)
        } finally { yuv.release() }
    }

    private fun draw(surface: Surface, tick: Int) {
        val id = ++counter and 4095
        draws.set(id, System.nanoTime())
        val canvas = surface.lockHardwareCanvas()
        try {
            canvas.drawColor(Color.WHITE)
            val offset = tick * 9
            for (i in 0..14) {
                val row = (i + offset / 96) % rows.size
                val top = (i * 96 - offset % 96).toFloat()
                paint.color = Color.HSVToColor(floatArrayOf((row * 57 % 360).toFloat(), .8f, .85f))
                canvas.drawCircle(44f, top + 48f, 28f, paint)
                paint.color = Color.DKGRAY
                canvas.drawText(rows[row], 96f, top + 44f, paint)
                paint.color = Color.LTGRAY
                canvas.drawRect(96f, top + 60, 210f + row * 3, top + 70, paint)
            }
            for (bit in 0..11) {
                paint.color = if (id and (1 shl bit) == 0) Color.BLACK else Color.WHITE
                canvas.drawRect(bit * 32f, 0f, (bit+1) * 32f, 24f, paint)
            }
        } finally { surface.unlockCanvasAndPost(canvas) }
    }

    private suspend fun stats(peer: PeerConnection): Map<String,Any> {
        val answer = CompletableDeferred<RTCStatsReport>()
        peer.getStats { report -> answer.complete(report) }
        return withTimeout(2000) { answer.await() }.statsMap.values.first {
            it.type == "outbound-rtp" && it.members["kind"] == "video"
        }.members
    }

    suspend fun run(egl: EglBase.Context, peer: PeerConnection, source: VideoSource, rates: List<Int>, epoch: Long) {
        val helper = SurfaceTextureHelper.create("Scrolling", egl)
        helper.setTextureSize(540, 1212)
        val surface = Surface(helper.surfaceTexture)
        helper.startListening { source.capturerObserver.capture(it, epoch) }
        try {
            for (fps in rates) {
                source.adaptOutputFormat(540, 1212, fps)
                // Pace input independently of the requested output. Skip missed ticks.
                suspend fun scroll(seconds: Int, offset: Int) {
                    val start = System.nanoTime()
                    var tick = 0
                    while (tick < seconds * 60) {
                        val due = start + tick * 1_000_000_000L / 60
                        val wait = due - System.nanoTime()
                        if (wait > 0) delay((wait + 999999) / 1000000)
                        draw(surface, tick + offset)
                        tick = maxOf(tick + 1, ((System.nanoTime()-start)*60/1_000_000_000).toInt())
                    }
                }
                scroll(2, 0)
                val before = stats(peer)
                synchronized(this) { decoded.clear(); age.clear() }
                val start = System.nanoTime()
                val from = counter
                scroll(6, 120)
                val seconds = (System.nanoTime() - start) / 1e9
                val (times, ages) = synchronized(this) { decoded.toList() to age.toList() }
                val after = stats(peer)
                fun delta(key: String) = (after[key] as Number).toDouble() - (before[key] as Number).toDouble()
                fun List<Long>.ms(p: Double) = sorted()[((size - 1) * p).toInt()] / 1e6
                check(times.size > 3 && ages.isNotEmpty()) { "No moving frames decoded" }
                val gaps = times.zipWithNext { a,b -> b-a }
                val encoded = delta("framesEncoded")
                Log.i("SkyMotion", String.format(Locale.US,
                    "cap=%d draw=%.1f encode=%.1f sent=%.1f decode=%.1f gap95=%.1fms age50/95=%.1f/%.1fms encodeMean=%.1fms Mbps=%.2f QP=%.1f",
                    fps,(counter-from)/seconds,encoded/seconds,delta("framesSent")/seconds,times.size/seconds,
                    gaps.ms(.95),ages.ms(.5),ages.ms(.95),delta("totalEncodeTime")*1000/encoded,delta("bytesSent")*8e-6/seconds,
                    if ("qpSum" in before && "qpSum" in after) delta("qpSum")/encoded else Double.NaN))
            }
        } finally {
            helper.stopListening()
            surface.release()
            helper.dispose()
        }
    }
}
