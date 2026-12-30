# Flare runtime classes accessed from native/Rust via JNI.
-keep class com.flare.runtime.FlareProbe { *; }
-keep class com.flare.runtime.FlareShortcuts { *; }
-keep class com.flare.runtime.FlareStepCounter { *; }
-keep class com.flare.runtime.FlareWindows { *; }
-keep class com.flare.runtime.ShortcutPinReceiver { *; }

# Keep crash/debug line info if needed.
-keepattributes SourceFile,LineNumberTable

# If your project uses WebView with JS, uncomment the following
# and specify the fully qualified class name to the JavaScript interface
# class:
#-keepclassmembers class fqcn.of.javascript.interface.for.webview {
#   public *;
#}
