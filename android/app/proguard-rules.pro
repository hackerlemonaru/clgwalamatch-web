# The shell has no reflection and no serialized models; the WebView does the
# work. Keep the JS bridge names intact in case one is added later.
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
