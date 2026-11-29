/**
 * Root build file. One module: the shell around the web app.
 *
 * The shell is deliberately thin — WebView, geolocation, file picker,
 * microphone, pull-to-refresh — because every product change ships as a web
 * deploy, not as an APK. See android/README.md for the update story.
 */
plugins {
    id("com.android.application") version "8.5.2" apply false
}
