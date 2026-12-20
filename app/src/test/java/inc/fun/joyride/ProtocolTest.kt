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

    @Test fun burstOfEncodedFramesGetsDistinctIncreasingStamps() {
        val stamps = FrameStamps()
        assertEquals(listOf(100L, 101L, 102L, 105L, 106L), listOf(100L, 100L, 100L, 105L, 104L).map(stamps::next))
    }

    @Test fun rotationPreservesCaptureBudgetAndEvenDimensions() {
        assertEquals(540 to 1212, SkydiveVideo.captureSize(1080, 2426))
        assertEquals(1212 to 540, SkydiveVideo.captureSize(2426, 1080))
        assertEquals(540 to 540, SkydiveVideo.captureSize(1080, 1080))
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
