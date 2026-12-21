package inc.`fun`.joyride.skydive

import org.webrtc.*
import java.nio.ByteBuffer
import java.util.concurrent.atomic.AtomicReference

/** STIME v3 user_data_unregistered SEI, inserted before the first coded slice.
 * The peer echoes this NTP millisecond to identify the picture it acted on. */
internal object SkydiveFrames {
    private val header = "0528768bb58b6d65473fa68d5354494d4503".chunked(2).map { it.toInt(16).toByte() }.toByteArray()
    // Start code, NAL header, escaped 42-byte payload and trailing bits.
    const val HEADROOM = 72

    fun timedSample(input: ByteBuffer, ms: Long, elapsedUs: Long,
                    out: ByteBuffer = ByteBuffer.allocateDirect(input.remaining() + HEADROOM)): ByteBuffer {
        val sample = input.slice()
        val cut = (0 until sample.limit() - 3).firstOrNull { i ->
            sample.get(i).toInt() == 0 && sample.get(i+1).toInt() == 0 && sample.get(i+2).toInt() == 1 &&
                (sample.get(i+3).toInt() and 31) in 1..5
        } ?: error("Missing H.264 slice")
        val at = if (cut > 0 && sample.get(cut-1).toInt() == 0) cut-1 else cut
        val fraction = (((ms % 1000) shl 32) + 999) / 1000
        val payload = ByteBuffer.allocate(42).put(header).putInt((ms / 1000).toInt())
            .putInt(fraction.toInt()).putLong(elapsedUs).putLong(Long.MIN_VALUE).array()
        out.clear()
        out.put(sample.duplicate().apply { limit(at) }).putInt(1).put(6)
        var zeros = 0
        for (b in payload) {
            if (zeros == 2 && (b.toInt() and 255) <= 3) { out.put(3); zeros = 0 }
            out.put(b)
            zeros = if (b.toInt() == 0) zeros + 1 else 0
        }
        out.put(0x80.toByte()).put(sample.apply { position(at) })
        // JNI sees the entire buffer capacity, so never expose a larger frame's tail.
        out.flip()
        return out.slice()
    }
}

// WebRTC can retime frames before encode. Keep the window on the pixels.
internal interface Captured { val epoch: Long }

internal fun tagged(buffer: VideoFrame.Buffer, epoch: Long): VideoFrame.Buffer {
    fun crop(x: Int, y: Int, w: Int, h: Int, width: Int, height: Int) =
        tagged(buffer.cropAndScale(x, y, w, h, width, height), epoch)
    return if (buffer is VideoFrame.TextureBuffer) object : VideoFrame.TextureBuffer by buffer, Captured {
        override val epoch = epoch
        override fun getUnscaledWidth() = buffer.unscaledWidth
        override fun getUnscaledHeight() = buffer.unscaledHeight
        override fun applyTransformMatrix(matrix: android.graphics.Matrix, width: Int, height: Int) =
            tagged(buffer.applyTransformMatrix(matrix, width, height), epoch) as VideoFrame.TextureBuffer
        override fun cropAndScale(x: Int, y: Int, w: Int, h: Int, width: Int, height: Int) =
            crop(x, y, w, h, width, height)
    } else object : VideoFrame.Buffer by buffer, Captured {
        override val epoch = epoch
        // Keep Java buffers native across JNI, including the loopback I420 source.
        override fun getBufferType() = VideoFrameBufferType.NATIVE
        override fun cropAndScale(x: Int, y: Int, w: Int, h: Int, width: Int, height: Int) =
            crop(x, y, w, h, width, height)
    }
}

internal fun CapturerObserver.capture(frame: VideoFrame, epoch: Long) {
    if (epoch >= 0) onFrameCaptured(VideoFrame(tagged(frame.buffer, epoch), frame.rotation, frame.timestampNs))
}

internal class FrameWindows {
    private val pending = linkedMapOf<Long, Long>()
    private var last = Long.MIN_VALUE

    @Synchronized fun record(timestamp: Long, epoch: Long?) {
        if (timestamp <= last) {
            pending.remove(timestamp)
            return
        }
        last = timestamp
        if (epoch == null) return
        if (pending.size >= 64) pending.remove(pending.keys.first())
        pending[timestamp] = epoch
    }

    @Synchronized fun take(timestamp: Long, current: Long) =
        pending.remove(timestamp)?.takeIf { it >= 0 && it == current }
}

// The picture ID and the H.264 timing payload share an NTP millisecond.
// Codec callbacks can arrive in the same millisecond even at 30 fps.
internal class PictureClock(
    private val now: () -> Long = System::nanoTime,
    private val waitNanos: (Long) -> Unit = { java.util.concurrent.locks.LockSupport.parkNanos(it) },
    private val origin: Long = System.currentTimeMillis() + 2_208_988_800_000L
) {
    private val start = now()
    private var earliest = 0L

    // Wait for real time to catch up, including after an early wake.
    fun next(): Pair<Long, Long> {
        var elapsed = now() - start
        while (elapsed < earliest) {
            check(!Thread.currentThread().isInterrupted)
            waitNanos(earliest - elapsed)
            elapsed = now() - start
        }
        val millis = elapsed / 1_000_000
        earliest = (millis + 1) * 1_000_000
        return (origin + millis) to (elapsed / 1000)
    }
}

internal class SkydiveVideo(context: EglBase.Context,
    val generation: () -> Long, val frame: (Long, Long, Int, Int) -> Unit,
    val failed: () -> Unit) : VideoEncoderFactory {
    companion object {
        const val MAX_FPS = 30

        // Keep the same pixel budget in both orientations and even H.264 dimensions.
        fun captureSize(width: Int, height: Int): Pair<Int, Int> {
            val longEdge = 270 * maxOf(width, height) / minOf(width, height) * 2
            return if (width > height) longEdge to 540 else 540 to longEdge
        }

        // Desktop commands use picture coordinates. On a slow connection
        // WebRTC should shed frames before changing the screen geometry.
        fun configure(sender: RtpSender) {
            val params = sender.parameters
            params.degradationPreference = RtpParameters.DegradationPreference.MAINTAIN_RESOLUTION
            params.encodings.forEach { it.maxBitrateBps = 1_500_000 }
            if (!sender.setParameters(params)) android.util.Log.w("Joyride", "Using WebRTC default rate control")
        }
    }

    private val factory = HardwareVideoEncoderFactory(context, false, false)
    // Preserve the clock across encoder recreation on the same connection.
    private val clock = PictureClock()
    override fun getSupportedCodecs() = factory.supportedCodecs.filter { it.name == "H264" }.toTypedArray()
    override fun createEncoder(codec: VideoCodecInfo): VideoEncoder? {
        if (codec.name != "H264") return null
        val encoder = factory.createEncoder(codec) ?: return null
        return object : VideoEncoder by encoder {
            // Reuse one allocation only after WebRTC releases its last reference.
            // Never block the codec if the previous frame is still in flight.
            private val spare = AtomicReference<ByteBuffer>()
            private val inputs = FrameWindows()
            override fun encode(frame: VideoFrame, info: VideoEncoder.EncodeInfo): VideoCodecStatus {
                inputs.record(frame.timestampNs, (frame.buffer as? Captured)?.epoch)
                return encoder.encode(frame, info)
            }
            override fun initEncode(settings: VideoEncoder.Settings, callback: VideoEncoder.Callback) =
                encoder.initEncode(settings) { image, info ->
                    try {
                        val needed = image.buffer.remaining() + SkydiveFrames.HEADROOM
                        val storage = spare.getAndSet(null)?.takeIf { it.capacity() >= needed }
                            ?: ByteBuffer.allocateDirect(needed)
                        val timed = synchronized(clock) {
                            val (stamp, elapsed) = clock.next()
                            val data = SkydiveFrames.timedSample(image.buffer, stamp, elapsed, storage)
                            val timed = EncodedImage.builder().setBuffer(data) { spare.compareAndSet(null, storage) }
                                .setEncodedWidth(image.encodedWidth).setEncodedHeight(image.encodedHeight)
                                .setCaptureTimeNs(image.captureTimeNs).setRotation(image.rotation)
                                .setFrameType(image.frameType).setQp(image.qp).createEncodedImage()
                            try {
                                val epoch = inputs.take(image.captureTimeNs, generation())
                                if (epoch != null) frame(epoch, stamp, image.encodedWidth, image.encodedHeight)
                                timed
                            } catch (failure: Throwable) {
                                timed.release()
                                throw failure
                            }
                        }
                        try {
                            callback.onEncodedFrame(timed, info)
                        } finally { timed.release() }
                    } catch (_: Exception) { failed() }
                }
        }
    }
}
