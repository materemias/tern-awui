plugins {
    id("com.android.application")
}

/** The app ships with tern-awui: its version is the repo's `package.json` version. */
val appVersion = (groovy.json.JsonSlurper().parse(rootProject.file("../package.json")) as Map<*, *>)["version"] as String
/** `major.minor.patch`, with any `-suffix` ignored, as one number that grows with every release. */
val appVersionCode = Regex("""(\d+)\.(\d+)\.(\d+)(-.*)?""").matchEntire(appVersion)?.destructured
    ?.let { (major, minor, patch) -> major.toInt() * 1_000_000 + minor.toInt() * 1_000 + patch.toInt() }
    ?: error("package.json version \"$appVersion\" is not major.minor.patch with an optional -suffix")
val releaseKeystore: String? = System.getenv("TERN_AWUI_KEYSTORE")

/**
 * The launcher icon's foreground bitmap is `assets/android-icon.png`, copied into the generated res so the repo keeps
 * one copy. `res/drawable/ic_launcher_foreground.xml` insets it into the visible 72dp of the 108dp layer.
 */
abstract class LauncherIconTask : DefaultTask() {
    @get:InputFile
    @get:PathSensitive(PathSensitivity.NONE)
    abstract val icon: RegularFileProperty

    @get:OutputDirectory
    abstract val outputDir: DirectoryProperty

    @TaskAction
    fun generate() {
        val out = outputDir.get().asFile
        out.deleteRecursively()
        icon.get().asFile.copyTo(out.resolve("mipmap-xxxhdpi/ic_launcher_tile.png"))
    }
}

val launcherIcon = tasks.register<LauncherIconTask>("generateLauncherIcon") {
    icon.set(rootProject.layout.projectDirectory.file("../assets/android-icon.png"))
}

android {
    namespace = "io.github.materemias.ternawui"
    compileSdk = 36

    defaultConfig {
        applicationId = "io.github.materemias.ternawui"
        minSdk = 29
        targetSdk = 36
        versionName = appVersion
        versionCode = appVersionCode
    }

    signingConfigs {
        if (releaseKeystore != null) {
            create("release") {
                storeFile = file(releaseKeystore)
                storePassword = System.getenv("TERN_AWUI_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("TERN_AWUI_KEY_ALIAS") ?: "tern-awui"
                keyPassword = System.getenv("TERN_AWUI_KEYSTORE_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            // Published builds use the release key (TERN_AWUI_KEYSTORE); a local build without it uses the debug key.
            signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    lint {
        // compileSdk/targetSdk 36 and the Gradle version are pinned on purpose.
        disable += setOf("OldTargetApi", "GradleDependency", "AndroidGradlePluginVersion")
    }
}

dependencies {
    implementation("androidx.core:core:1.17.0")
    implementation(platform("com.google.firebase:firebase-bom:35.2.0"))
    implementation("com.google.firebase:firebase-messaging")
}

androidComponents {
    onVariants { variant ->
        variant.sources.res?.addGeneratedSourceDirectory(launcherIcon, LauncherIconTask::outputDir)
    }
}
