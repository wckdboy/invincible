package sh.invincible.bot.ui

import android.content.Context
import android.content.ContextWrapper
import android.content.SharedPreferences
import android.view.View
import androidx.compose.runtime.AbstractApplier
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Composition
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.ProvidableCompositionLocal
import androidx.compose.runtime.Recomposer
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.GraphicsLayerScope
import androidx.compose.ui.layout.AlignmentLine
import androidx.compose.ui.layout.FirstBaseline
import androidx.compose.ui.layout.LastBaseline
import androidx.compose.ui.layout.LayoutModifier
import androidx.compose.ui.layout.Measurable
import androidx.compose.ui.layout.MeasurePolicy
import androidx.compose.ui.layout.MeasureResult
import androidx.compose.ui.layout.MeasureScope
import androidx.compose.ui.layout.ParentDataModifier
import androidx.compose.ui.layout.Placeable
import androidx.compose.ui.node.LayoutModifierNode
import androidx.compose.ui.node.ModifierNodeElement
import androidx.compose.ui.node.ParentDataModifierNode
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.ViewConfiguration
import androidx.compose.ui.text.intl.Locale
import androidx.compose.ui.text.intl.LocaleList
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.constrainHeight
import androidx.compose.ui.unit.constrainWidth
import java.util.IdentityHashMap
import kotlin.math.ceil
import kotlinx.coroutines.Dispatchers

/**
 * Where a composable's parts land, measured on the JVM: no device, no Robolectric, nothing but Compose itself. The composable is
 * really composed (its own code, its own values), and each node it emits is measured and placed by its own measure policy and
 * its own modifiers. Only its words are stood in for, as so many characters of a nominal size wrapped in the width they have,
 * since a font needs Android. So what stands over what is the app's; how tall a line is, and what is drawn, are not.
 *
 * It knows composables that lay themselves out in one pass. A part it cannot measure (a lazy list, one composed as it is
 * measured) stops it with that part's name, never passed over.
 *
 * [LayoutProbeTest] holds it: it sees words over words. What it reaches for inside Compose ([LOCAL_OWNER], a node's measure
 * policy and modifier) is not Compose's promise: a Compose that moves one stops every test of this, and none of the app.
 */
internal class LayoutProbe(width: Int, private val fontScale: Float = 1f, content: @Composable () -> Unit) {
    /** A part as placed, in pixels a dp wide: its words, if it is words; the part it stands in; whether its words are cut. */
    class Part(val at: IntRect, val words: String?, val within: Part?, val cut: Boolean = false) {
        override fun toString() = "${words?.let { "\"$it\"" } ?: "a part"} at ${at.left},${at.top} ${at.width}x${at.height}"
    }

    private val density = Density(1f, fontScale)
    private val children = IdentityHashMap<Any, MutableList<Any>>()
    private val placed = ArrayList<Part>()
    private var origin = IntOffset.Zero
    private var within: Part? = null

    /** Those placed only to ask where their lines are, while that is asked; null: placed to stay. */
    private var asked: ArrayList<Laid>? = null

    /** Every part there is, the outermost first. */
    val parts: List<Part> get() = placed
    val words: List<Part> get() = placed.filter { !it.words.isNullOrBlank() }

    /** Every two words of it that stand one over the other, and every two parts of one column, row or box of its outermost. */
    val overlaps: List<String>
        get() {
            val outermost = placed.filter { it.within != null && it.within.within == null }
            return (words.pairs() + outermost.pairs()).filter { (a, b) -> !a.at.intersect(b.at).let { it.width <= 0 || it.height <= 0 } }.map { (a, b) -> "$a over $b" }.distinct()
        }

    /** Words broken inside one of them, for want of width (a path or a command breaks at its slashes and dashes, as Android's). */
    val broken: List<String>
        get() = words.filter { w -> w.at.height > ceil(20 * fontScale) && w.words!!.split(' ', '\n', '\u00a0', '/', '-').maxOf { it.length } * 8 * fontScale > w.at.width }.map { "$it" }

    /** Words it has no room for, past the most lines they may take: a row's own one line, meant to be cut, among them. */
    val cut: List<String> get() = words.filter { it.cut }.map { "$it" }

    private fun List<Part>.pairs() = flatMapIndexed { i, a -> drop(i + 1).map { a to it } }

    init {
        val root = Any()
        val tree = object : AbstractApplier<Any>(root) {
            override fun insertTopDown(index: Int, instance: Any) = Unit
            override fun insertBottomUp(index: Int, instance: Any) { children.getOrPut(current) { ArrayList() }.add(index, instance) }
            override fun remove(index: Int, count: Int) = Unit
            override fun move(from: Int, to: Int, count: Int) = Unit
            override fun onClear() = Unit
        }
        Composition(tree, Recomposer(Dispatchers.Unconfined)).setContent {
            CompositionLocalProvider(LOCAL_OWNER provides stub(OWNER), LocalDensity provides density, LocalView provides View(null), LocalContext provides context) { content() }
        }
        val whole = children[root]?.single() ?: error("nothing was composed")
        with(Scope(density)) { with(placing) { measurable(whole).measure(Constraints(maxWidth = width)).place(0, 0) } }
        check(placed.isNotEmpty()) { "nothing was placed" }
    }

    private class Scope(d: Density) : MeasureScope, Density by d {
        override val layoutDirection = LayoutDirection.Ltr
        val placing = object : Placeable.PlacementScope() {
            override val parentWidth = 0
            override val parentLayoutDirection = LayoutDirection.Ltr
        }
    }

    /** A node as its parent measures it: its modifiers, the outermost first, around its measure policy over its children. */
    private fun measurable(node: Any): Measurable {
        val elements = modifier(node).foldIn(ArrayList<Modifier.Element>()) { all, element -> all.apply { add(element) } }
        val text = elements.lastOrNull { it.javaClass.simpleName.let { n -> "Text" in n && n.endsWith("Element") && field(it, "text") != null } }
        val made = elements.filter { it !== text }.map { if (it is ModifierNodeElement<*>) it.create() else it }
        var data: Any? = null
        for (m in made.asReversed()) when (m) {
            is ParentDataModifierNode -> data = with(m) { density.modifyParentData(data) }
            is ParentDataModifier -> data = with(m) { density.modifyParentData(data) }
        }
        var inner: Measurable = if (text != null) Words(text, data) else Content(node, data)
        for (m in made.asReversed()) when (m) {
            is LayoutModifierNode -> inner = if (m.javaClass.simpleName == TOUCH) Modified(inner, data, TOUCH) { measurable, c -> touchable(measurable, c) } else Modified(inner, data, m.javaClass.simpleName) { measurable, c -> with(m) { measure(measurable, c) } }
            is LayoutModifier -> inner = Modified(inner, data, m.javaClass.simpleName) { measurable, c -> with(m) { measure(measurable, c) } }
        }
        return inner
    }

    /** A thing to touch, in no less than 48: as material3's own step does it, which asks its window how much that is. */
    private fun MeasureScope.touchable(measurable: Measurable, c: Constraints): MeasureResult {
        val inner = measurable.measure(c)
        val w = maxOf(inner.width, 48)
        val h = maxOf(inner.height, 48)
        return layout(w, h) { inner.place((w - inner.width) / 2, (h - inner.height) / 2) }
    }

    private abstract inner class Measured(override val parentData: Any?) : Measurable {
        abstract val name: String
        abstract fun MeasureScope.result(c: Constraints): MeasureResult

        /** What it is kept as, once placed: its words, or a part ("") of its own; null, a modifier's step to it. */
        open val shown: String? get() = null

        /** Whether it was measured short of its words. */
        var cut = false

        override fun measure(constraints: Constraints): Placeable = try {
            Laid(Scope(density).result(constraints), constraints, shown, parentData, cut)
        } catch (e: RuntimeException) {
            throw if (e is Unmeasured) e else Unmeasured("the layout probe can't measure $name", e)
        }

        override fun minIntrinsicWidth(height: Int) = measure(Constraints(maxHeight = height)).width
        override fun maxIntrinsicWidth(height: Int) = measure(Constraints(maxHeight = height)).width
        override fun minIntrinsicHeight(width: Int) = measure(Constraints(maxWidth = width)).height
        override fun maxIntrinsicHeight(width: Int) = measure(Constraints(maxWidth = width)).height
    }

    private inner class Content(val node: Any, data: Any?) : Measured(data) {
        override val name: String get() = call(node, "getMeasurePolicy").javaClass.name
        override val shown get() = ""
        override fun MeasureScope.result(c: Constraints): MeasureResult = with(call(node, "getMeasurePolicy") as MeasurePolicy) { measure((children[node] ?: emptyList()).map { measurable(it) }, c) }
    }

    private inner class Modified(val inner: Measurable, data: Any?, override val name: String, val by: MeasureScope.(Measurable, Constraints) -> MeasureResult) : Measured(data) {
        override fun MeasureScope.result(c: Constraints) = by(inner, c)
    }

    /** Words, as so many characters 8 wide in lines 20 tall (at text size 1), wrapped in the width they have. */
    private inner class Words(element: Any, data: Any?) : Measured(data) {
        override val name = "words"
        override val shown: String = field(element, "text").toString()
        private val most = field(element, "maxLines") as? Int ?: Int.MAX_VALUE
        private val least = field(element, "minLines") as? Int ?: 1
        override fun MeasureScope.result(c: Constraints): MeasureResult {
            val one = 8 * fontScale
            val line = 20 * fontScale
            val across = if (c.hasBoundedWidth) maxOf(1, (c.maxWidth / one).toInt()) else Int.MAX_VALUE
            val needed = shown.split("\n").sumOf { maxOf(1, ceil(it.length / across.toDouble()).toInt()) }
            val lines = needed.coerceIn(least, maxOf(least, most))
            cut = needed > lines
            val w = ceil(minOf(shown.split("\n").maxOf { it.length }, across) * one).toInt()
            return layout(c.constrainWidth(w), c.constrainHeight(ceil(lines * line).toInt()), mapOf(FirstBaseline to (line * 0.75f).toInt(), LastBaseline to ((lines - 1) * line + line * 0.75f).toInt())) {}
        }
    }

    private inner class Laid(val result: MeasureResult, constraints: Constraints, val shown: String?, override val parentData: Any?, val cut: Boolean) : Placeable() {
        private var at = IntOffset.Zero

        init {
            measuredSize = IntSize(result.width, result.height)
            measurementConstraints = constraints
        }

        override fun placeAt(position: IntOffset, zIndex: Float, layerBlock: (GraphicsLayerScope.() -> Unit)?) {
            at = position
            asked?.let { it += this; return }
            val from = origin
            val outer = within
            origin += position
            if (shown != null) within = Part(IntRect(origin, IntSize(measuredWidth, measuredHeight)), shown.ifEmpty { null }, outer, cut).also { placed += it }
            result.placeChildren()
            within = outer
            origin = from
        }

        /** Where a line of it is: its own, or its children's, placed to ask them. */
        override fun get(alignmentLine: AlignmentLine): Int = result.alignmentLines[alignmentLine] ?: run {
            val outer = asked
            val inside = ArrayList<Laid>()
            asked = inside
            result.placeChildren()
            asked = outer
            inside.mapNotNull { laid -> laid[alignmentLine].takeIf { it != AlignmentLine.Unspecified }?.plus(laid.at.y) }.minOrNull() ?: AlignmentLine.Unspecified
        }
    }

    class Unmeasured(message: String, cause: Throwable) : IllegalStateException(message, cause)

    private companion object {
        const val TOUCH = "MinimumInteractiveModifierNode"
        val OWNER: Class<*> = Class.forName("androidx.compose.ui.node.Owner")

        @Suppress("UNCHECKED_CAST")
        val LOCAL_OWNER = Class.forName("androidx.compose.ui.platform.CompositionLocalsKt").getMethod("getLocalOwner").invoke(null) as ProvidableCompositionLocal<Any>

        val touch = object : ViewConfiguration {
            override val longPressTimeoutMillis = 500L
            override val doubleTapTimeoutMillis = 300L
            override val doubleTapMinTimeMillis = 40L
            override val touchSlop = 18f
        }

        /** No setting is kept on it. */
        val context = object : ContextWrapper(null) {
            override fun getApplicationContext(): Context = this
            override fun getSharedPreferences(name: String?, mode: Int) = stub(SharedPreferences::class.java) as SharedPreferences
        }

        /** What a composition asks its device, answered with nothing: no setting kept, no toolbar, no clipboard. */
        fun stub(kind: Class<*>): Any = java.lang.reflect.Proxy.newProxyInstance(LayoutProbe::class.java.classLoader, arrayOf(kind)) { self, method, with ->
            val type = method.returnType
            when {
                method.name == "equals" -> self === with!![0]
                method.name == "hashCode" -> System.identityHashCode(self)
                method.name == "toString" -> kind.simpleName
                kind == SharedPreferences::class.java && with?.size == 2 -> with[1]
                type == LocaleList::class.java -> LocaleList(listOf(Locale("en-US")))
                type == Density::class.java -> Density(1f)
                type == LayoutDirection::class.java -> LayoutDirection.Ltr
                type == ViewConfiguration::class.java -> touch
                type.isInterface -> stub(type)
                type == Boolean::class.javaPrimitiveType -> false
                type == Int::class.javaPrimitiveType -> 0
                type == Long::class.javaPrimitiveType -> 0L
                type == Float::class.javaPrimitiveType -> 0f
                else -> null
            }
        }

        fun call(on: Any, name: String): Any = on.javaClass.methods.first { it.name == name && it.parameterCount == 0 }.invoke(on)!!

        fun field(on: Any, name: String): Any? = generateSequence<Class<*>>(on.javaClass) { it.superclass }.firstNotNullOfOrNull { c -> c.declaredFields.firstOrNull { it.name == name } }?.apply { isAccessible = true }?.get(on)

        /** A node's modifier: its own, or the one it was given before it has a window to draw in (LayoutNode.pendingModifier). */
        fun modifier(node: Any): Modifier = (field(node, "pendingModifier") ?: call(node, "getModifier")) as Modifier
    }
}
