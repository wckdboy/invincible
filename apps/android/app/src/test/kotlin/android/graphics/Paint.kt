package android.graphics

/** Android's, as LayoutProbe's compositions need it on a JVM: each node keeps one; nothing is drawn with it. */
open class Paint @JvmOverloads constructor(@Suppress("unused") flags: Int = 0) {
    enum class Style { FILL, STROKE, FILL_AND_STROKE }
    enum class Cap { BUTT, ROUND, SQUARE }
    enum class Join { MITER, ROUND, BEVEL }

    var color = 0
    var style = Style.FILL
    var strokeWidth = 0f
}
