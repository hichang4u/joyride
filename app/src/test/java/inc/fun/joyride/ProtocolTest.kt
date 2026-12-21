package inc.`fun`.joyride.skydive

import org.junit.Assert.*
import org.junit.Test
import java.nio.ByteBuffer
import org.json.JSONObject

class ProtocolTest {
    @Test fun scaledBufferKeepsCaptureWindow() {
        val pixels = object : org.webrtc.VideoFrame.Buffer {
            override fun getWidth() = 10
            override fun getHeight() = 10
            override fun retain() {}
            override fun release() {}
            override fun toI420() = error("Unexpected conversion")
            override fun cropAndScale(x: Int, y: Int, w: Int, h: Int, width: Int, height: Int) = this
        }
        val scaled = tagged(pixels, 7).cropAndScale(0, 0, 10, 10, 5, 5)
        assertEquals(7L, (scaled as Captured).epoch)
    }

    @Test fun delayedFramesNeverAcquireTheNextWindow() {
        val windows = FrameWindows()
        windows.record(100, 7)
        assertNull(windows.take(100, 8))
        windows.record(101, 8)
        windows.record(102, null)
        assertNull(windows.take(102, 8))
        assertEquals(8L, windows.take(101, 8))
        assertNull(windows.take(101, 8))
        windows.record(103, 8)
        windows.record(103, 9)
        assertNull(windows.take(103, 9))
    }

    @Test fun rotationPreservesCaptureBudgetAndEvenDimensions() {
        assertEquals(540 to 1212, SkydiveVideo.captureSize(1080, 2426))
        assertEquals(1212 to 540, SkydiveVideo.captureSize(2426, 1080))
        assertEquals(540 to 540, SkydiveVideo.captureSize(1080, 1080))
    }

    @Test fun signalingRecognizesOnlyExplicitUsageLimits() {
        fun limited(status: Int, body: String) =
            SkydiveSignaling.Status(status, body.byteInputStream()).usageLimited()
        assertTrue(limited(429, """{"error":{"type":"usage_limit_reached"}}"""))
        assertTrue(limited(400, """{"code":"rate_limit_exceeded"}"""))
        assertFalse(limited(429, """{"error":{"code":"input_size_limit_exceeded"}}"""))
        assertFalse(limited(429, """{"message":"rate_limit_exceeded"}"""))
        assertFalse(limited(429, "Too many requests"))
        assertFalse(limited(403, """{"code":"rate_limit_exceeded"}"""))
        assertFalse(SkydiveSignaling.Status(429, null).usageLimited())
    }

    @Test fun accessDenialIsSeparateFromLoginAndTransportErrors() {
        fun denied(code: Int, detail: String = "") =
            SkydiveSignaling.Status(code, detail.byteInputStream()).accessDenied()
        assertTrue(denied(403))
        assertTrue(denied(400, "skydive_not_enabled"))
        assertTrue(denied(400, "Your account does not have access"))
        assertTrue(denied(400, "You don't have access to Skydive"))
        assertFalse(denied(401))
        assertFalse(denied(429))
        assertFalse(denied(400, "invalid access token"))
        assertFalse(denied(400, "unsupported platform"))
    }

    @Test fun burstFramesWaitForTheNextRealMillisecond() {
        var ns = 0L
        val waits = mutableListOf<Long>()
        val clock = PictureClock({ ns }, { waits.add(it); ns += it }, 4_000_000_000_000L)
        ns = 591_100_000
        val first = clock.next()
        ns = 591_920_000
        val second = clock.next()
        assertEquals(first.first + 1, second.first)
        assertEquals(592_000L, second.second)
        assertEquals(listOf(80_000L), waits)
        ns = 625_000_000
        assertEquals(4_000_000_000_625L, clock.next().first)
        assertEquals(1, waits.size)
    }

    @Test fun earlyWakeStillMatchesTheEmbeddedTimestamp() {
        var ns = 0L
        var wakes = 0
        val clock = PictureClock({ ns }, { if (wakes++ > 0) ns += it }, 3_950_123_456_788L)
        clock.next()
        val (stamp, elapsed) = clock.next()
        assertEquals(2, wakes)
        val sample = SkydiveFrames.timedSample(ByteBuffer.wrap(byteArrayOf(0,0,1,101,1)), stamp, elapsed)
        sample.position(23)
        val seconds = sample.int.toLong() and 0xffffffffL
        val millis = ((sample.int.toLong() and 0xffffffffL) * 1000) shr 32
        assertEquals(stamp, seconds * 1000 + millis)
    }

    @Test fun timing() {
        val prefix = byteArrayOf(0,0,0,1,103,12,0,0,1,104,4)
        val slice = byteArrayOf(0,0,0,1,101,99,11)
        val input = ByteBuffer.wrap(prefix + slice)
        val sample = SkydiveFrames.timedSample(input, 3_950_123_456_789, 0L)
        val bytes = ByteArray(sample.remaining()).also { sample.get(it) }
        assertArrayEquals(prefix + byteArrayOf(0,0,0,1,6,5,40), bytes.copyOf(prefix.size+7))
        assertArrayEquals(slice, bytes.takeLast(slice.size).toByteArray())
        assertEquals(0, input.position())
        val time = ByteBuffer.wrap(bytes, prefix.size + 5 + 18, 8)
        assertEquals(3950123456L, time.int.toLong() and 0xffffffffL)
        assertEquals(789L, ((time.int.toLong() and 0xffffffffL) * 1000) shr 32)
    }
    @Test fun reusedBufferExposesOnlyThisFrame() {
        val storage = ByteBuffer.allocateDirect(4096)
        val prefix = byteArrayOf(0, 0, 1, 101)
        val large = ByteBuffer.wrap(prefix + ByteArray(1200) { 49 })
        SkydiveFrames.timedSample(large, 1050, 18, storage)
        val input = ByteBuffer.wrap(prefix + byteArrayOf(21, 7))
        val fresh = SkydiveFrames.timedSample(input, 2000, 0)
        val reused = SkydiveFrames.timedSample(input, 2000, 0, storage)
        assertEquals(fresh, reused)
        assertTrue(reused.isDirect)
        assertEquals(fresh.remaining(), reused.capacity())
    }
    @Test fun signaling() {
        val offer = SkydiveSignaling.offer("sdp")
        assertEquals("skydive", offer.getJSONObject("session").getString("type"))
        assertEquals(0, offer.getJSONObject("transport").getInt("dcid"))
        val ink = SkydiveSignaling.offer("sdp", SkydiveSignaling.Platform.MACOS_EVALUATION, true)
        fun drawing(o: JSONObject) = o.getJSONObject("session").getJSONObject("computer")
            .getJSONObject("drawing").getJSONArray("supported")
        assertEquals(0, drawing(offer).length())
        assertEquals(2, drawing(ink).length())
        assertEquals("ink", drawing(ink).getString(0))
        assertEquals("annotations.clear", drawing(ink).getString(1))
        val answer = JSONObject("""{"session":{"id":"a"},"transport":{"type":"webrtc","sdp":"v=0"}}""")
        assertEquals("a", SkydiveSignaling.parse(answer).id())
        answer.getJSONObject("transport").put("dcid", 1)
        assertThrows(java.io.IOException::class.java) { SkydiveSignaling.parse(answer) }
    }
}
