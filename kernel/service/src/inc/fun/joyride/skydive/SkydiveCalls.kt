package inc.`fun`.joyride.skydive

import android.content.Context
import android.os.Handler
import android.os.Looper
import com.dokar.quickjs.QuickJs
import com.dokar.quickjs.binding.function
import kotlinx.coroutines.*
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.Executors

/** A single queue owns the JS heap. The peer can only supply data, never source. */
internal class SkydiveCalls(
    context: Context, private val send: (String) -> Unit,
    private val activate: () -> Unit, private val end: (Outcome) -> Unit,
    private val dispatch: (String, JSONObject, (Boolean) -> Unit) -> Unit,
) : AutoCloseable {
    enum class Outcome { FINISHED, FAILED, ACCESS_DENIED, LIMITED }
    private val worker = Executors.newSingleThreadExecutor { Thread(it, "Skydive-protocol") }.asCoroutineDispatcher()
    private val scope = CoroutineScope(worker + SupervisorJob())
    private val main = Handler(Looper.getMainLooper())
    private val alarms = mutableMapOf<Long, Runnable>()
    private var js: QuickJs? = null
    private lateinit var pump: ByteArray
    private var current = ""
    @Volatile private var closed = false

    init {
        scope.launch {
            try {
                val engine = QuickJs.create(worker)
                js = engine
                engine.function("randomUUID") { UUID.randomUUID().toString() }
                engine.function("takeMessage") { current }
                engine.function("utf8Size") { (it[0] as String).toByteArray().size }
                engine.function("activate") { if (!closed) main.post(activate); Unit }
                engine.function("endCall") { args ->
                    val outcome = when {
                        args[1] == true -> Outcome.ACCESS_DENIED
                        args.getOrNull(2) == true -> Outcome.LIMITED
                        args[0] == true -> Outcome.FAILED
                        else -> Outcome.FINISHED
                    }
                    if (!closed) main.post { end(outcome) }
                    Unit
                }
                engine.function("sendMessage") { if (!closed) send(it[0] as String) }
                engine.function("alarm") { args ->
                    val id = (args[0] as Number).toLong()
                    val task = Runnable { post("alarm", id = id) }
                    alarms[id] = task
                    main.postDelayed(task, (args[1] as Number).toLong())
                    Unit
                }
                engine.function("cancelAlarm") { args ->
                    alarms.remove((args[0] as Number).toLong())?.let { main.removeCallbacks(it) }
                    Unit
                }
                engine.function("dispatch") { args ->
                    val id = (args[0] as Number).toLong()
                    val method = args[1] as String
                    val params = JSONObject(args[2] as String)
                    main.post { if (!closed) dispatch(method, params) { post("reply", it, id) } }
                    Unit
                }
                fun asset(name: String) = context.assets.open(name).bufferedReader().use { it.readText() }
                // Node imports are supplied by the embedded host in peer.mjs.
                val code = listOf("commands", "android", "session", "peer").joinToString("\n") { name ->
                    asset("skydive/$name.mjs").lineSequence().filterNot { it.startsWith("import ") }
                        .joinToString("\n") { it.removePrefix("export ") }
                }
                engine.evaluate<Unit>("const timing = " + asset("skydive/timing.json") + ";\n" + code + "\nvoid 0;")
                pump = engine.compile("pump()", "message.js")
            } catch (e: Exception) {
                android.util.Log.e("Joyride", "Protocol initialization failed " + e.javaClass.simpleName)
                main.post { end(Outcome.FAILED) }
            }
        }
    }

    fun post(type: String, value: Any? = null, id: Long = 0) {
        if (closed) return
        scope.launch {
            if (closed) return@launch
            if (type == "alarm") alarms.remove(id)
            current = JSONObject().put("type", type).put("value", value).put("id", id).toString()
            try { js?.evaluate<Unit>(pump) }
            catch (_: Exception) { main.post { end(Outcome.FAILED) } }
            finally { current = "" }
        }
    }

    override fun close() {
        closed = true
        scope.launch {
            alarms.values.forEach { main.removeCallbacks(it) }
            js?.close()
            worker.close()
        }
    }
}
