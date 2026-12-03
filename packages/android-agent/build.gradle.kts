// AGP 9 compiles Kotlin itself (built-in Kotlin), so there is no Kotlin
// plugin to apply. Its Kotlin Gradle plugin is pinned here instead; without
// this AGP uses the older one it bundles.
buildscript {
    dependencies {
        classpath("org.jetbrains.kotlin:kotlin-gradle-plugin:2.5.0")
    }
}

plugins {
    id("com.android.application") version "9.5.3"
}

android {
    namespace = "dev.astur.agent"
    compileSdk = 35

    defaultConfig {
        applicationId = "dev.astur.agent"
        minSdk = 23
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0-alpha.0"
        testInstrumentationRunner = "dev.astur.agent.AsturInstrumentationRunner"
    }

    sourceSets {
        getByName("androidTest") {
            kotlin.directories.add("../../agents/android-uiautomator")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin {
    jvmToolchain(17)
}

dependencies {
    androidTestImplementation("androidx.test:core:1.7.0")
    androidTestImplementation("androidx.test:runner:1.7.0")
    androidTestImplementation("androidx.test.uiautomator:uiautomator:2.4.1")
}
