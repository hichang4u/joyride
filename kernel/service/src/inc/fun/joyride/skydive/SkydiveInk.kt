package inc.`fun`.joyride.skydive

import android.content.Context
import android.graphics.*
import android.os.SystemClock
import android.text.Layout
import android.text.StaticLayout
import android.text.TextPaint
import android.text.TextUtils
import android.view.View
import org.json.JSONObject
import kotlin.math.ceil
import kotlin.math.roundToInt

// Desktop Skydive's light palette in sRGB. Ink is opaque, so translucent
// label and fill colors use their appearance over white, independent of theme.
private val inkBlue = 0xff0088ff.toInt()

private fun inkColor(name: String): Int = when (name.lowercase()) {
    "red" -> 0xffff383c.toInt()
    "orange" -> 0xffff8d28.toInt()
    "yellow" -> 0xffffcc00.toInt()
    "green" -> 0xff34c759.toInt()
    "cyan" -> 0xff00c0e8.toInt()
    "blue" -> inkBlue
    "purple" -> 0xffcb30e0.toInt()
    "pink" -> 0xffff2d55.toInt()
    "white" -> Color.WHITE
    "black" -> Color.BLACK
    "gray", "grey" -> 0xff8e8e93.toInt()
    "primary" -> 0xff272727.toInt()
    "secondary", "placeholder" -> 0xff808080.toInt()
    "tertiary" -> 0xffbdbdbd.toInt()
    "quaternary", "primaryfill", "separator" -> 0xffe6e6e6.toInt()
    "secondaryfill" -> 0xffebebeb.toInt()
    "tertiaryfill" -> 0xfff3f3f3.toInt()
    "quaternaryfill" -> 0xfff8f8f8.toInt()
    "accent" -> 0xff007aff.toInt()
    "link" -> 0xff0068da.toInt()
    else -> runCatching { Color.parseColor(name) or Color.BLACK }.getOrDefault(inkBlue)
}

/** Committed artwork is local to one focused window. No bitmap of the underlying app is kept. */
internal class SkydiveInk @JvmOverloads constructor(
    context: Context,
    supersededMs: Long = InkMarks.DEFAULT_SUPERSEDED_MS,
    private val clock: () -> Long = SystemClock::uptimeMillis,
) : View(context) {
    private val marks = InkMarks<(Canvas) -> Unit>(supersededMs)
    private val d = resources.displayMetrics.density
    private val safeTop = 44 * d
    private val expiry = Runnable { prune() }

    fun clear() {
        removeCallbacks(expiry)
        if (!marks.clear()) return
        invalidate()
    }

    internal fun prune() {
        val removed = marks.prune(clock())
        scheduleExpiry()
        if (removed) invalidate()
    }

    private fun scheduleExpiry() {
        removeCallbacks(expiry)
        val next = marks.nextExpiry() ?: return
        postDelayed(expiry, (next - clock()).coerceAtLeast(1L))
    }

    fun add(params: JSONObject, pictureWidth: Int, pictureHeight: Int): Boolean {
        if (width <= 0 || height <= safeTop || pictureWidth <= 0 || pictureHeight <= 0) return false
        val points = params.getJSONArray("xy")
        if (points.length() !in 2..8192 || points.length() % 2 != 0) return false
        val pixels = FloatArray(points.length()) { index ->
            val horizontal = index % 2 == 0
            val bound = if (horizontal) pictureWidth else pictureHeight
            val position = points.getInt(index)
            if (position !in 0 until bound) return false
            position.toFloat() / bound * (if (horizontal) width else height)
        }
        val size = params.getDouble("size").toFloat()
        if (!size.isFinite() || size <= 0f) return false
        val thickness = size.coerceIn(1f, 64f) * width / pictureWidth
        val text = params.optString("text")
        val name = params.optString("color", if (text.isEmpty()) "blue" else "white")
        val color = inkColor(name)
        val now = clock()
        if (text.isEmpty()) {
            val stroke = Path().apply {
                moveTo(pixels[0], pixels[1])
                for (i in 2 until pixels.size step 2) lineTo(pixels[i], pixels[i+1])
            }
            if ((1 until pixels.size step 2).all { pixels[it] + thickness/2 <= safeTop }) return false
            marks.addStroke(pen(stroke, pixels, color, thickness), now)
        } else {
            if (pixels.size != 2 || text.isBlank() || text.length > 8192) return false
            val (box, draw) = caption(text, pixels[0], pixels[1], color, thickness)
            marks.addCaption(draw, box, now)
        }
        scheduleExpiry()
        invalidate()
        return true
    }

    private fun pen(path: Path, xy: FloatArray, tint: Int, thickness: Float): (Canvas) -> Unit {
        val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            strokeCap = Paint.Cap.ROUND
            strokeJoin = Paint.Join.ROUND
            style = Paint.Style.STROKE
            color = tint
            strokeWidth = thickness
        }
        val rim = Paint(paint).apply {
            color = if (Color.luminance(tint) > .55f) 0x99000000.toInt() else 0xcaffffff.toInt()
            strokeWidth += 1.5f * d
        }
        return { canvas ->
            if (xy.size == 2) {
                canvas.drawPoint(xy[0], xy[1], rim)
                canvas.drawPoint(xy[0], xy[1], paint)
            } else {
                canvas.drawPath(path, rim)
                canvas.drawPath(path, paint)
            }
        }
    }

    private fun caption(text: String, x: Float, y: Float, tint: Int, size: Float): Pair<InkMarks.Box, (Canvas) -> Unit> {
        val paint = TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
            textSize = size.coerceIn(15*d, 32*d)
            typeface = SkydiveBubble.typeface
            color = tint
        }
        val bubble = SkydiveBubble(d, paint)
        // Keep explicitly requested dark lettering legible.
        if (Color.luminance(tint) < .18f) bubble.paint.color = 0xf5ffffff.toInt()
        val margin = (8*d).roundToInt()
        val maxWidth = (width - 2*(bubble.side + margin)).coerceAtLeast(1)
        val wrap = ceil(Layout.getDesiredWidth(text, paint)).toInt().coerceIn(1, maxWidth)
        val lines = StaticLayout.Builder.obtain(text, 0, text.length, paint, wrap)
            .setIncludePad(false).setLineSpacing(bubble.lineGap.toFloat(), 1f)
            .setMaxLines(8).setEllipsize(TextUtils.TruncateAt.END).build()
        val w = wrap + 2*bubble.side
        val h = lines.height + bubble.top + bubble.bottom
        val left = (x.roundToInt() - bubble.side).coerceAtMost(width - w - margin).coerceAtLeast(margin)
        val top = (y.roundToInt() - bubble.top).coerceAtMost(height - h - margin).coerceAtLeast(ceil(safeTop).toInt())
        bubble.fit(lines.lineCount, h)
        bubble.setBounds(left, top, left + w, top + h)
        return InkMarks.Box(left, top, left + w, top + h) to { canvas ->
            bubble.draw(canvas)
            canvas.save()
            canvas.translate((left + bubble.side).toFloat(), (top + bubble.top).toFloat())
            lines.draw(canvas)
            canvas.restore()
        }
    }

    override fun onDetachedFromWindow() {
        clear()
        super.onDetachedFromWindow()
    }

    override fun onDraw(canvas: Canvas) {
        canvas.clipRect(0f, safeTop, width.toFloat(), height.toFloat())
        marks.forEach { it(canvas) }
    }
}
