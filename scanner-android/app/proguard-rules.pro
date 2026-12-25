# The WebView bridge is reached from JavaScript by name — keep it.
-keepclassmembers class app.broplus.scanner.** {
    @android.webkit.JavascriptInterface <methods>;
}
