package inc.`fun`.joyride.skydive

import android.os.SystemClock
import android.util.Log
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.webrtc.*
import java.nio.ByteBuffer

/** Synthetic pixels only. Exercises the packaged engine, codec and peer on the actual phone. */
class LoopbackTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val received = Channel<String>(8)
    private fun DataChannel.listen(open: CompletableDeferred<Unit>, receive: (String) -> Unit) {
        registerObserver(object : DataChannel.Observer {
            override fun onBufferedAmountChange(previous: Long) {}
            override fun onStateChange() { if (state() == DataChannel.State.OPEN) open.complete(Unit) }
            override fun onMessage(buffer: DataChannel.Buffer) = receive(Charsets.UTF_8.decode(buffer.data).toString())
        })
    }
    private fun DataChannel.text(value: String) {
        check(send(DataChannel.Buffer(ByteBuffer.wrap(value.toByteArray()), false)))
    }

    @Test fun startupErrorsCrossTheEmbeddedBridge(): Unit = runBlocking {
        checkStartupError("access_denied", SkydiveCalls.Outcome.ACCESS_DENIED)
        checkStartupError("rate_limit_exceeded", SkydiveCalls.Outcome.LIMITED)
        checkStartupError("input_size_limit_exceeded", SkydiveCalls.Outcome.FAILED)
    }

    private suspend fun checkStartupError(code: String, expected: SkydiveCalls.Outcome) {
        val outcome = CompletableDeferred<SkydiveCalls.Outcome>()
        val calls = SkydiveCalls(context, {}, { fail("Unexpected session") },
            { outcome.complete(it) }) { _, _, _ -> fail("Unexpected input") }
        try {
            calls.post("start", JSONObject().put("id", "test").put("task", ""))
            calls.post("event", """{"type":"error","error":{"code":"$code"}}""")
            assertEquals(expected, withTimeout(5000) { outcome.await() })
        } finally {
            calls.close()
        }
    }

    @Test fun textureFramesKeepTheirCaptureWindow() {
        PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(context).createInitializationOptions())
        val egl = EglBase.create()
        val epoch = java.util.concurrent.atomic.AtomicLong(7)
        val metadata = java.util.concurrent.atomic.AtomicLong(-1)
        val output = java.util.concurrent.LinkedBlockingQueue<Long>()
        val video = SkydiveVideo(egl.eglBaseContext, epoch::get,
            { window, _, _, _ -> metadata.set(window) }, { output.offer(-2) })
        val encoder = checkNotNull(video.createEncoder(video.supportedCodecs.first()))
        val factory = PeerConnectionFactory.builder().createPeerConnectionFactory()
        val source = factory.createVideoSource(true)
        val track = factory.createVideoTrack("texture", source)
        val frames = java.util.concurrent.LinkedBlockingQueue<VideoFrame>()
        val sink = VideoSink { it.retain(); frames.offer(it) }
        val helper = SurfaceTextureHelper.create("Texture", egl.eglBaseContext)
        helper.setTextureSize(320, 240)
        val surface = android.view.Surface(helper.surfaceTexture)
        try {
            val settings = VideoEncoder.Settings(2, 320, 240, 500, 30, 1, false, VideoEncoder.Capabilities(false))
            assertEquals(VideoCodecStatus.OK, encoder.initEncode(settings) { _, _ ->
                // Metadata precedes the encoded output, even when a stale picture has none.
                output.offer(metadata.getAndSet(-1))
            })
            track.addSink(sink)
            source.capturerObserver.onCapturerStarted(true)
            helper.startListening { source.capturerObserver.capture(it, epoch.get()) }
            val info = VideoEncoder.EncodeInfo(arrayOf(EncodedImage.FrameType.VideoFrameKey))
            fun encode(changeWindow: Boolean): Long {
                val canvas = surface.lockCanvas(null)
                canvas.drawColor(android.graphics.Color.BLUE)
                surface.unlockCanvasAndPost(canvas)
                val frame = checkNotNull(frames.poll(1500, java.util.concurrent.TimeUnit.MILLISECONDS)) { "No texture" }
                try {
                    val texture = frame.buffer as VideoFrame.TextureBuffer
                    val transformed = texture.applyTransformMatrix(android.graphics.Matrix(), 320, 240)
                    try {
                        assertEquals(epoch.get(), (transformed as Captured).epoch)
                        assertEquals(texture.unscaledWidth, transformed.unscaledWidth)
                        assertEquals(texture.unscaledHeight, transformed.unscaledHeight)
                    } finally { transformed.release() }
                    if (changeWindow) epoch.incrementAndGet()
                    assertEquals(VideoCodecStatus.OK, encoder.encode(frame, info))
                } finally { frame.release() }
                return checkNotNull(output.poll(1500, java.util.concurrent.TimeUnit.MILLISECONDS)) { "No encoded frame" }
            }
            assertEquals(7L, encode(false))
            assertEquals(-1L, encode(true))
            assertEquals(8L, encode(false))
        } finally {
            helper.stopListening()
            track.removeSink(sink)
            frames.forEach { it.release() }
            encoder.release()
            source.capturerObserver.onCapturerStopped()
            surface.release()
            helper.dispose()
            track.dispose()
            source.dispose()
            factory.dispose()
            egl.release()
        }
    }

    @Test fun webRtcAndCommands(): Unit = runBlocking {
        val started = SystemClock.elapsedRealtime()
        PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(context).createInitializationOptions())
        val egl = EglBase.create()
        val stamp = CompletableDeferred<Long>()
        val decoded = CompletableDeferred<Unit>()
        val epoch = java.util.concurrent.atomic.AtomicLong(7)
        val sizes = Channel<Pair<Int, Int>>(Channel.CONFLATED)
        val pictures = Channel<Pair<Long,Long>>(Channel.CONFLATED)
        val rates = InstrumentationRegistry.getArguments().getString("motion")?.split(",")?.map { it.toInt() }.orEmpty()
        val probe = if (rates.isNotEmpty()) MotionProbe() else null
        val ready = CompletableDeferred<Unit>()
        val sent = Channel<String>(8)
        val calls = SkydiveCalls(context, { sent.trySend(it) }, { ready.complete(Unit) },
            { ready.completeExceptionally(IllegalStateException("Protocol closed")) }) { method, p, ack ->
            when (method) {
                "type_text", "skydive_label" -> received.trySend(p.getString("text"))
                "skydive_ink" -> received.trySend(if (p.optBoolean("clear")) "clear" else p.getJSONArray("xy").toString())
            }
            ack(true)
        }
        val encoder = SkydiveVideo(egl.eglBaseContext, epoch::get, { window, time, w, h ->
            calls.post("frame", JSONObject().put("frame_id", time).put("input_video_capture_ntp_ms", time)
                .put("width", w).put("height", h).put("input_window", window))
            pictures.trySend(window to time)
            stamp.complete(time)
        }, { stamp.completeExceptionally(IllegalStateException("Encoder failed")) })
        assertTrue("No hardware encoder", encoder.supportedCodecs.isNotEmpty())
        val factory = PeerConnectionFactory.builder().setVideoEncoderFactory(encoder)
            .setVideoDecoderFactory(HardwareVideoDecoderFactory(egl.eglBaseContext)).createPeerConnectionFactory()
        val observer = PeerEvents()
        val receiver = object : PeerEvents() {
            override fun onTrack(transceiver: RtpTransceiver) {
                (transceiver.receiver.track() as? VideoTrack)?.addSink {
                    sizes.trySend(it.rotatedWidth to it.rotatedHeight)
                    if (!decoded.complete(Unit)) probe?.received(it)
                }
            }
        }
        val config = PeerConnection.RTCConfiguration(emptyList()).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
        }
        val a = factory.createPeerConnection(config, observer)!!
        val b = factory.createPeerConnection(config, receiver)!!
        listOf(a,b).forEach { it.setAudioPlayout(false); it.setAudioRecording(false) }
        val source = factory.createVideoSource(true)
        val track = factory.createVideoTrack("screen", source)
        a.addTransceiver(MediaStreamTrack.MediaType.MEDIA_TYPE_AUDIO,
            RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.SEND_ONLY))
        val sender = a.addTransceiver(track, RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.SEND_ONLY)).sender
        SkydiveVideo.configure(sender)
        val init = DataChannel.Init().apply { negotiated = true; id = 0 }
        val client = a.createDataChannel("", init)
        val server = b.createDataChannel("", init)
        val opened = CompletableDeferred<Unit>()
        val messages = Channel<String>(8)
        client.listen(CompletableDeferred()) { calls.post("event", it) }
        server.listen(opened) { messages.trySend(it) }
        try {
            withTimeout(15000L + rates.size * 12000L) {
                val offer = Description().also { a.createOffer(it, MediaConstraints()) }.await()!!
                Description().also { a.setLocalDescription(it, offer) }.await()
                observer.gathered.await()
                Description().also { b.setRemoteDescription(it, a.localDescription) }.await()
                val answer = Description().also { b.createAnswer(it, MediaConstraints()) }.await()!!
                Description().also { b.setLocalDescription(it, answer) }.await()
                receiver.gathered.await()
                calls.post("start", JSONObject().put("id","demo").put("task","type").put("ink",true))
                Description().also { a.setRemoteDescription(it, b.localDescription) }.await()
                opened.await()
                Log.i("Joyride", "Test channel open")
                server.text("""{"type":"session.created","session":{"id":"demo"}}""")
                client.text(sent.receive())
                val request = JSONObject(messages.receive())
                assertEquals("input.text.append", request.getString("type"))
                server.text(JSONObject().put("type","input.accepted").put("delivery","inference_transport")
                    .put("client_event_id",request.getString("event_id")).toString())
                ready.await()
                Log.i("Joyride", "Test typed handshake complete")
                source.capturerObserver.onCapturerStarted(true)
                val frames = launch {
                    while (isActive && !decoded.isCompleted) {
                        val frame = VideoFrame(JavaI420Buffer.allocate(540,1212),0,System.nanoTime())
                        source.capturerObserver.capture(frame, epoch.get())
                        frame.release()
                        delay(67)
                    }
                }
                val time = stamp.await()
                Log.i("Joyride", "Test encoded picture")
                decoded.await()
                frames.cancelAndJoin()
                val first = SystemClock.elapsedRealtime()
                server.text("""{"type":"computer.label.updated","label":"Hello","input_video_capture_ntp_ms":$time}""")
                assertEquals("Hello", received.receive())
                server.text("""{"type":"computer.commands","batch_seq":0,"updates":[{"op":"ready","command_id":"stroke","input_video_capture_ntp_ms":$time,"command":{"type":"computer.ink","tool":"pen","points":["12,123","18,200"],"size":4,"color":"blue"}},{"op":"ready","command_id":"clear","input_video_capture_ntp_ms":$time,"command":{"type":"computer.annotations.clear"}}]}""")
                assertEquals("[12,123,18,200]", received.receive())
                client.text(sent.receive())
                assertEquals("succeeded", JSONObject(messages.receive()).getJSONArray("results").getJSONObject(0).getString("status"))
                assertEquals("clear", received.receive())
                client.text(sent.receive())
                assertEquals("succeeded", JSONObject(messages.receive()).getJSONArray("results").getJSONObject(0).getString("status"))
                val command = """{"type":"computer.commands","batch_seq":1,"updates":[{"op":"ready","command_id":"1","input_video_capture_ntp_ms":$time,"command":{"type":"computer.text","text":"Café 🚀\nhello"}}]}"""
                server.text(command)
                assertEquals("Café 🚀\nhello", received.receive())
                client.text(sent.receive())
                val result = JSONObject(messages.receive()).getJSONArray("results").getJSONObject(0)
                assertEquals("succeeded", result.getString("status"))
                Log.i("Joyride", "Test first decode ${first-started} ms, command round trip ${SystemClock.elapsedRealtime()-first} ms")
                server.text(command.replace("\"1\"","\"2\"").replace("seq\":1", "seq\":2"))
                client.text(sent.receive())
                assertEquals("skipped", JSONObject(messages.receive()).getJSONArray("results").getJSONObject(0).getString("status"))
                if (probe == null) for ((w,h) in listOf(1212 to 540, 540 to 1212)) {
                    calls.post("interrupt")
                    val window = epoch.incrementAndGet()
                    source.adaptOutputFormat(w, h, SkydiveVideo.MAX_FPS)
                    val feed = launch {
                        while (isActive) {
                            val frame = VideoFrame(JavaI420Buffer.allocate(w,h), 0, System.nanoTime())
                            source.capturerObserver.capture(frame, epoch.get())
                            frame.release()
                            delay(67)
                        }
                    }
                    while (sizes.receive() != (w to h)) continue
                    feed.cancelAndJoin()
                    var picture = pictures.receive()
                    while (picture.first != window) picture = pictures.receive()
                    server.text("""{"type":"computer.label.updated","label":"Rotated","input_video_capture_ntp_ms":${picture.second}}""")
                    assertEquals("Rotated", received.receive())
                }
                probe?.run(egl.eglBaseContext, a, source, rates, epoch.get())
            }
        } finally {
            calls.close()
            client.unregisterObserver()
            server.unregisterObserver()
            client.dispose()
            server.dispose()
            a.dispose()
            b.dispose()
            source.capturerObserver.onCapturerStopped()
            track.dispose()
            source.dispose()
            factory.dispose()
            egl.release()
        }
    }
}
