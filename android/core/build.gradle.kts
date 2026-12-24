plugins {
    alias(libs.plugins.kotlin.jvm)
    alias(libs.plugins.kotlin.serialization)
    `java-test-fixtures`
}

kotlin { compilerOptions { allWarningsAsErrors = true; jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17 } }
java { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }

dependencies {
    api(libs.coroutines.core)
    api(libs.okhttp)
    implementation(libs.serialization.json)
    testFixturesImplementation(libs.junit)
    testImplementation(libs.junit)
    testImplementation(libs.coroutines.test)
    testImplementation(libs.okhttp.mockwebserver)
}

// The same Rust code as on the phone, built for this computer.
val rust = rootDir.resolve("../client-crypto")
val hostLibrary = layout.buildDirectory.dir("rust")
val buildRust = tasks.register<Exec>("buildRust") {
    inputs.files(fileTree(rust) { include("src/**", "Cargo.*", "build-android.sh") })
    outputs.dir(hostLibrary)
    commandLine(rust.resolve("build-android.sh"), "--host", hostLibrary.get().asFile)
}

tasks.test {
    dependsOn(buildRust)
    systemProperty("java.library.path", hostLibrary.get().asFile.path)
    jvmArgs("--enable-native-access=ALL-UNNAMED")
}
