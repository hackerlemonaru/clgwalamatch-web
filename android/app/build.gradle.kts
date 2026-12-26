plugins {
    id("com.android.application")
}

android {
    namespace = "in.clgwalamatch.app"
    compileSdk = 34

    defaultConfig {
        applicationId = "in.clgwalamatch.app"
        minSdk = 26
        targetSdk = 34
        versionCode = (System.getenv("ANDROID_VERSION_CODE") ?: "1").toInt()
        versionName = System.getenv("ANDROID_VERSION_NAME") ?: "1.0"
        resourceConfigurations += listOf("en", "hi")

        /**
         * The one URL the shell loads. Overridable per build so a staging APK can
         * point at another origin without touching Java.
         */
        buildConfigField(
            "String",
            "APP_URL",
            "\"${System.getenv("APP_URL") ?: "https://www.clgwalamatch.in"}\"",
        )
    }

    buildFeatures {
        buildConfig = true
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
            // Signing is supplied by the workflow when the keystore secrets exist;
            // without them this produces an unsigned bundle, which still builds.
        }
        debug {
            applicationIdSuffix = ".debug"
            versionNameSuffix = "-debug"
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    packaging {
        resources.excludes += setOf("META-INF/*.kotlin_module")
    }
}

dependencies {
    implementation("androidx.core:core:1.13.1")
    // Google sign-in runs in a Chrome Custom Tab, never in the WebView.
    implementation("androidx.browser:browser:1.8.0")
    implementation("androidx.swiperefreshlayout:swiperefreshlayout:1.1.0")
    implementation("androidx.webkit:webkit:1.11.0")
}
