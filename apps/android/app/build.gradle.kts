import java.time.LocalDateTime
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.plugin.compose")
}

// A build is numbered by its time (UTC, yyyymmddHHMM, as the Apple app's are): its version code is the minutes since
// 2026 began, so a later build always installs over an earlier one. Without one it is a developer's build, code 1.
val build: String? = providers.gradleProperty("invincible.build").orNull
val stamp = DateTimeFormatter.ofPattern("yyyyMMddHHmm")
val code = build?.let { ((LocalDateTime.parse(it, stamp).toEpochSecond(ZoneOffset.UTC) - 1_767_225_600L) / 60).toInt() } ?: 1

// The release key lives outside the repository: scripts/release.sh hands its path and password over in the environment.
val keystore: String? = providers.environmentVariable("INVINCIBLE_ANDROID_KEYSTORE").orNull

// A call newer than the oldest Android this app runs on stops the app there, and no test sees one. Lint does, and follows each
// check of the version, so its word on that (NewApi) is read with the unit tests, wherever they run (NewApiTest). Where they are
// all that is asked for, lint checks that alone (seconds; all of it, minutes); where anything else is, a release or lint itself,
// nothing of lint's is narrowed. A run of named tests waits for it only where it names it.
val unitTests = "testDebugUnitTest"
val asked = gradle.startParameter.taskNames
val named = asked.filterIndexed { i, _ -> i > 0 && asked[i - 1] == "--tests" }
val testsAlone = asked.isNotEmpty() && asked.filterIndexed { i, it -> it != "--tests" && asked.getOrNull(i - 1) != "--tests" }.all { it.substringAfterLast(':') == unitTests }
val newApi = named.isEmpty() || named.any { "NewApi" in it }

android {
    namespace = "sh.invincible.bot"
    compileSdk = 37
    // Compose 1.13 (material3 1.5, Material 3 Expressive) compiles against 37.1 or later.
    compileSdkMinor = 2
    defaultConfig {
        applicationId = "sh.invincible.bot"
        minSdk = 29
        targetSdk = 36
        versionCode = code
        versionName = "0.1.0" + (build?.let { " ($it)" } ?: "-dev")
    }
    buildFeatures {
        compose = true
        buildConfig = false
    }
    androidResources {
        // Its words are English: the libraries' other languages would only make it bigger.
        localeFilters += "en"
    }
    signingConfigs {
        if (keystore != null) {
            create("release") {
                storeFile = file(keystore)
                storePassword = providers.environmentVariable("INVINCIBLE_ANDROID_KEYSTORE_PASSWORD").get()
                keyAlias = "invincible"
                keyPassword = providers.environmentVariable("INVINCIBLE_ANDROID_KEYSTORE_PASSWORD").get()
                storeType = "PKCS12"
            }
        }
    }
    buildTypes {
        debug {
            applicationIdSuffix = ".debug"
            versionNameSuffix = " debug"
        }
        release {
            optimization { enable = true }
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            if (keystore != null) signingConfig = signingConfigs.getByName("release")
        }
        // What phones run, for timing it (scripts/perf.ts): the release's R8 and its shipped profile, not debuggable,
        // profileable from the shell (src/benchmark), signed with the debug key so any developer's machine builds it, and
        // beside the others as sh.invincible.bot.benchmark. A debug build runs its code through the interpreter and the
        // JIT, so its times are a debug build's (29 November 2026: a cold start 2.5 s against 0.46 to 0.7).
        create("benchmark") {
            initWith(getByName("release"))
            signingConfig = signingConfigs.getByName("debug")
            applicationIdSuffix = ".benchmark"
            versionNameSuffix = " benchmark"
            isDebuggable = false
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    sourceSets {
        // (No pictures of the agents: each is an orb of glyphs it draws itself, ui/Orb.kt. Its mark is a vector drawable.)
        // The parity vectors the Apple app is held to, read where they are: this app is held to the same bytes.
        getByName("test").resources.srcDir("../../apple/InvincibleTests/Fixtures")
    }
    packaging {
        resources {
            excludes += setOf("META-INF/*.version", "META-INF/**/*.kotlin_module", "kotlin/**", "**/*.kotlin_builtins", "DebugProbesKt.bin")
        }
    }
    lint {
        if (testsAlone) {
            checkOnly += "NewApi"
            ignoreTestSources = true
        }
    }
    // Nothing about its libraries goes into the app for a store to read: what it's built from is in this repository.
    dependenciesInfo {
        includeInApk = false
        includeInBundle = false
    }
}

tasks.withType<Test>().matching { it.name == unitTests }.configureEach {
    if (newApi) {
        val report = layout.buildDirectory.file("reports/lint-results-debug.xml")
        dependsOn("lintReportDebug")
        inputs.file(report).withPathSensitivity(PathSensitivity.NONE)
        systemProperty("invincible.lint", report.get().asFile.path)
    }
}

dependencies {
    implementation(platform("androidx.compose:compose-bom:2026.11.01"))
    implementation("androidx.activity:activity-compose:1.13.0")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.material3:material3")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
    implementation("androidx.profileinstaller:profileinstaller:1.4.0")
    debugImplementation("androidx.compose.ui:ui-tooling")
    testImplementation("junit:junit:4.13.2")
}
