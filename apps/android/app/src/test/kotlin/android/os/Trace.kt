package android.os

/** Android's, as LayoutProbe's compositions need it on a JVM: no trace is kept. */
object Trace {
    @JvmStatic fun beginSection(name: String) = Unit
    @JvmStatic fun endSection() = Unit
    @JvmStatic fun isEnabled() = false
}
