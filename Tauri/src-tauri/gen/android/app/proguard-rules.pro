# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# If your project uses WebView with JS, uncomment the following
# and specify the fully qualified class name to the JavaScript interface
# class:
#-keepclassmembers class fqcn.of.javascript.interface.for.webview {
#   public *;
#}

# Uncomment this to preserve the line number information for
# debugging stack traces.
#-keepattributes SourceFile,LineNumberTable

# If you keep the line number information, uncomment this to
# hide the original source file name.
#-renamesourcefileattribute SourceFile

# Keep JNI entry points and native callbacks invoked by Rust
-keep class com.holad.app.MediaService {
    public static void updateFromNative(java.lang.String, java.lang.String, java.lang.String, java.lang.String, double, boolean, double, float, boolean);
    public static void setConnectActive(boolean);
}
-keepclassmembers class com.holad.app.MediaSessionPlugin {
    native boolean nativeOnMediaAction(java.lang.String, double);
    native void nativeOnAudioDeviceChanged(java.lang.String);
    static native void nativeLog(java.lang.String, java.lang.String, java.lang.String);
}
-keepclassmembers class com.holad.app.MainActivity {
    public static native void initNdkContext(android.content.Context);
}