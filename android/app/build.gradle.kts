import javax.inject.Inject
import org.gradle.process.ExecOperations

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
    alias(libs.plugins.ksp)
}

android {
    namespace = "bloodchat"
    compileSdk { version = release(37) { minorApiLevel = 2 } }
    ndkVersion = "28.2.13676358"

    defaultConfig {
        applicationId = "dev.bloodchat.app"
        minSdk = 26
        targetSdk = 36
        versionCode = 1
        versionName = "0.1"
        testInstrumentationRunner = "bloodchat.TestRunner"
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    buildTypes {
        debug {
            // `adb reverse tcp:3000 tcp:3000` leads there, from the emulator and from a phone on a cable.
            buildConfigField("String", "SERVER", "\"http://localhost:3000\"")
        }
        release {
            // -Pserver=https://chat.example.com
            buildConfigField("String", "SERVER", "\"${providers.gradleProperty("server").getOrElse("https://chat.example.com")}\"")
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    lint {
        warningsAsErrors = true
        // Versions are changed deliberately, not because a newer one came out.
        disable += setOf("GradleDependency", "NewerVersionAvailable", "AndroidGradlePluginVersion", "OldTargetApi")
    }
}

kotlin { compilerOptions { allWarningsAsErrors = true } }

// The layout of both databases, so that a later version can prove that it still opens this one's outbox.
ksp { arg("room.schemaLocation", "$projectDir/schemas") }

/** Builds `client-crypto` for every kind of phone. */
abstract class BuildRust @Inject constructor(private val exec: ExecOperations) : DefaultTask() {
    @get:InputFiles @get:PathSensitive(PathSensitivity.RELATIVE) abstract val sources: ConfigurableFileCollection
    @get:Internal abstract val script: RegularFileProperty
    @get:OutputDirectory abstract val out: DirectoryProperty

    @TaskAction fun build() {
        exec.exec { commandLine(script.get().asFile.path, out.get().asFile.path) }
    }
}

val rust = rootDir.resolve("../client-crypto")
val buildRust = tasks.register<BuildRust>("buildRust") {
    sources.from(fileTree(rust) { include("src/**", "Cargo.*", "build-android.sh") })
    script = rust.resolve("build-android.sh")
}
androidComponents.onVariants { it.sources.jniLibs?.addGeneratedSourceDirectory(buildRust, BuildRust::out) }

dependencies {
    implementation(project(":core"))
    implementation(libs.coroutines.android)
    implementation(libs.serialization.json)
    implementation(platform(libs.compose.bom))
    implementation(libs.compose.material3)
    implementation(libs.activity.compose)
    implementation(libs.lifecycle.viewmodel.compose)
    implementation(libs.lifecycle.runtime.compose)
    implementation(libs.room.runtime)
    ksp(libs.room.compiler)
    debugImplementation(libs.compose.ui.test.manifest)
    androidTestImplementation(platform(libs.compose.bom))
    androidTestImplementation(testFixtures(project(":core")))
    androidTestImplementation(libs.compose.ui.test)
    androidTestImplementation(libs.androidx.test.runner)
    androidTestImplementation(libs.androidx.test.junit)
}
