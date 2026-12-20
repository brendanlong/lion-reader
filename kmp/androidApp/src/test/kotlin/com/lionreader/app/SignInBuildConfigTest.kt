package com.lionreader.app

import com.lionreader.shared.api.AppSignIn
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * The build's sign-in values, which Gradle sets (the manifest needs them), are the server's. Only
 * debug builds run unit tests; the release path shares the debug one's prefix in
 * `build.gradle.kts`, and the server derives the debug package from the release one the way the
 * build's `applicationIdSuffix` does, so the package check covers the release app's too.
 */
class SignInBuildConfigTest {
    @Test
    fun claimsTheRedirectTheServerSendsTheDebugAppsSignInsTo() {
        assertEquals(AppSignIn.DEBUG_CALLBACK_PATH, BuildConfig.SIGN_IN_CALLBACK_PATH)
    }

    @Test
    fun isThePackageTheServerPublishesTheDebugAppsKeysFor() {
        assertEquals(AppSignIn.DEBUG_PACKAGE, BuildConfig.APPLICATION_ID)
    }

    @Test
    fun claimsTheIntentActionTheServersDebugSignInPageSends() {
        assertEquals(AppSignIn.DEBUG_SIGN_IN_ACTION, BuildConfig.DEBUG_SIGN_IN_ACTION)
    }
}
