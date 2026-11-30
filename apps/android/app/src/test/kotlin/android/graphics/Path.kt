package android.graphics

/** Android's, as LayoutProbe's compositions need it on a JVM: an icon keeps one; nothing is drawn with it. */
class Path {
    enum class FillType { WINDING, EVEN_ODD, INVERSE_WINDING, INVERSE_EVEN_ODD }

    var fillType = FillType.WINDING
}
