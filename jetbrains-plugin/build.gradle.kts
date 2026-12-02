import kotlinx.kover.gradle.plugin.dsl.CoverageUnit
import org.jetbrains.intellij.platform.gradle.IntelliJPlatformType
import org.jetbrains.kotlin.gradle.dsl.JvmDefaultMode
import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import org.jetbrains.kotlin.gradle.dsl.KotlinVersion

plugins {
    id("org.jetbrains.kotlin.jvm") version "2.2.21"
    id("org.jetbrains.intellij.platform") version "2.20.1"
    id("org.jetbrains.kotlinx.kover") version "0.9.11"
}

group = "brain"
version = providers.gradleProperty("pluginVersion").get()

repositories {
    mavenCentral()
    intellijPlatform {
        defaultRepositories()
    }
}

dependencies {
    intellijPlatform {
        create(IntelliJPlatformType.PhpStorm, providers.gradleProperty("platformVersion"))
        bundledPlugin("org.jetbrains.plugins.terminal")
        pluginVerifier()
    }
    testImplementation(platform("org.junit:junit-bom:5.14.4"))
    testImplementation("org.junit.jupiter:junit-jupiter")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
        // 2023.3 bundles the Kotlin 1.9 standard library; nothing newer may be called.
        // That API version is deprecated in this compiler, and still supported: the warning says nothing new.
        apiVersion.set(KotlinVersion.KOTLIN_1_9)
        languageVersion.set(KotlinVersion.KOTLIN_2_0)
        freeCompilerArgs.add("-Xsuppress-version-warnings")
        // Interface methods with a body stay in the interface. Otherwise a class that implements one of the
        // platform's interfaces, as the tool window factory does, gets copies of its internal methods,
        // and the Plugin Verifier counts those as uses of internal API.
        jvmDefault.set(JvmDefaultMode.NO_COMPATIBILITY)
    }
}

java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}

intellijPlatform {
    pluginConfiguration {
        version = project.version.toString()
        ideaVersion {
            sinceBuild = providers.gradleProperty("sinceBuild")
            // Open-ended: the plugin uses only what the platform has kept for years.
            untilBuild = provider { null }
        }
    }
    // Nothing to search for in the settings: the one page needs no index.
    buildSearchableOptions = false
    pluginVerification {
        ides {
            // The oldest IDE the plugin claims to run in, and the newest PhpStorm.
            create(IntelliJPlatformType.PhpStorm, providers.gradleProperty("platformVersion"))
            create(IntelliJPlatformType.PhpStorm, "2026.3.0.1")
        }
    }
}

tasks.test {
    useJUnitPlatform()
}

// These start a real IDE window. The tests of the plugin run without one; nothing here may start an IDE.
for (name in listOf("testUi", "testIdePerformance", "runIde")) {
    tasks.named(name) { enabled = false }
}

/** The Kotlin standard library for the end-to-end program, which runs without the IDE that otherwise brings it. */
val e2eRuntime: Configuration by configurations.creating

dependencies {
    e2eRuntime("org.jetbrains.kotlin:kotlin-stdlib:1.9.24")
}

/**
 * The bridge on the stand-in IDE of the tests as a program of its own
 * (`brain.jetbrains.e2e.E2eMain`): brain's own test `test/int-ide-jetbrains.test.ts` runs
 * brain's real client against it, and is skipped while this jar has not been built.
 */
val e2eJar by tasks.registering(Jar::class) {
    archiveFileName = "brain-jetbrains-e2e.jar"
    destinationDirectory = layout.buildDirectory.dir("e2e")
    from(sourceSets.main.get().output) {
        exclude("brain/jetbrains/platform/**", "META-INF/**")
    }
    from(sourceSets.test.get().output) {
        include("brain/jetbrains/e2e/**", "brain/jetbrains/core/Fake*")
    }
    from(e2eRuntime.map { zipTree(it) }) {
        exclude("META-INF/**")
    }
    duplicatesStrategy = DuplicatesStrategy.EXCLUDE
    manifest {
        attributes("Main-Class" to "brain.jetbrains.e2e.E2eMainKt")
    }
}

/**
 * The installable plugin is also put next to the sources, as the VS Code extension keeps
 * its .vsix. A copy of its own, not an output: the project folder is every task's input.
 */
val projectFolder: File = layout.projectDirectory.asFile

tasks.named<Zip>("buildPlugin") {
    doLast {
        val zip = archiveFile.get().asFile
        zip.copyTo(projectFolder.resolve(zip.name), overwrite = true)
    }
}

/**
 * Only the thin adapter to the IntelliJ Platform (`brain.jetbrains.platform`) is left out
 * of the coverage: it calls the IDE and cannot run without one. Everything it does is
 * decided in `brain.jetbrains.core`, which the tests cover in full. See the README.
 */
kover {
    currentProject {
        instrumentation {
            disabledForTestTasks.addAll("testUi", "testIdePerformance")
        }
    }
    reports {
        filters {
            excludes {
                packages("brain.jetbrains.platform")
            }
        }
        verify {
            rule {
                minBound(100, CoverageUnit.LINE)
                minBound(100, CoverageUnit.BRANCH)
            }
        }
    }
}

tasks.check {
    dependsOn(tasks.named("koverVerify"))
}
