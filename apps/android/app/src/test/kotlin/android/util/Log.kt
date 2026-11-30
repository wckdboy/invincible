package android.util

/** Android's, as LayoutProbe's compositions need it on a JVM: what stopped one is said on the test's error output. */
object Log {
    @JvmStatic fun e(tag: String?, message: String?): Int = 0.also { System.err.println("$tag: $message") }
    @JvmStatic fun e(tag: String?, message: String?, cause: Throwable?): Int = e(tag, message).also { cause?.printStackTrace() }
}
