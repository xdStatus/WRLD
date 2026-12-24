package com.wrld.player

import org.junit.Assert.*
import org.junit.Test

class OnboardingPolicyTest {
    @Test fun freshInstallRequiresGoogleBeforeEitherPlayerWorks() {
        val setup = PlayerSetup.initial(false)
        assertEquals("signin", setup.stage(false))
        assertFalse(setup.canFinish(false))
        assertFalse(setup.canUseSource("device"))
        assertFalse(setup.canUseSource("cloud"))
        assertEquals("sources", setup.stage(true))
        assertTrue(setup.canFinish(true))
        assertFalse(setup.canUseSource("cloud"))
    }
    @Test fun cloudOnlySetupDoesNotExposeDevicePlayer() {
        val setup = PlayerSetup(complete = true, localEnabled = false)
        assertEquals("", setup.stage(true))
        assertEquals("signin", setup.stage(false))
        assertTrue(setup.canUseSource("cloud"))
        assertFalse(setup.canUseSource("device"))
        assertFalse(setup.canFinish(true))
    }
    @Test fun enablingLocalPermitsOfflineUseAndDisablingKeepsCloud() {
        val setup = PlayerSetup(complete = true, localEnabled = true)
        assertEquals("", setup.stage(false))
        assertTrue(setup.canUseSource("device"))
        assertTrue(setup.canUseSource("cloud"))
        assertFalse(setup.canUseSource("unknown"))
        assertFalse(setup.copy(localEnabled = false).canUseSource("device"))
    }
    @Test fun existingInstallationsKeepExistingPlayersWithoutReplayingSetup() {
        val migrated = PlayerSetup.initial(true)
        assertTrue(migrated.complete)
        assertTrue(migrated.localEnabled)
        assertEquals("", migrated.stage(false))
        assertEquals("", migrated.stage(true))
        assertFalse(migrated.canFinish(true))
    }
}
