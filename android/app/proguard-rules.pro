# yt-dlp wrapper: found by name / filled in by Jackson.
-keep class com.yausername.** { *; }
-keep class org.apache.commons.compress.archivers.zip.** { *; }
-dontwarn com.fasterxml.jackson.**
-keep class com.fasterxml.jackson.databind.ObjectMapper { *; }
-dontwarn java.beans.**
-dontwarn org.apache.commons.**
-dontwarn org.tukaani.xz.**
-dontwarn org.objectweb.asm.**
-dontwarn com.github.luben.zstd.**
-dontwarn org.brotli.dec.**
# libtorrent calls back into these from native code.
-keep class org.libtorrent4j.** { *; }
