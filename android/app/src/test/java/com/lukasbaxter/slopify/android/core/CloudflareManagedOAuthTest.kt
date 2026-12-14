package com.lukasbaxter.slopify.android.core

import com.lukasbaxter.slopify.android.core.auth.CloudflareManagedOAuth
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class CloudflareManagedOAuthTest {
    @Test fun callbackRequiresExactSchemeHostPathAndState() {
        val state = "state-123"
        assertEquals("code-456", CloudflareManagedOAuth.callbackCode("slopify://access/complete?state=$state&code=code-456", state))
        assertNull(CloudflareManagedOAuth.callbackCode("slopify://access/complete?state=wrong&code=code-456", state))
        assertNull(CloudflareManagedOAuth.callbackCode("slopify://other/complete?state=$state&code=x", state))
        assertNull(CloudflareManagedOAuth.callbackCode("slopify://access/complete?state=$state&code=x&code=y", state))
        assertNull(CloudflareManagedOAuth.callbackCode("slopify://access/complete?state=$state&error=access_denied", state))
        assertNull(CloudflareManagedOAuth.callbackCode("slopify://access/complete?state=$state&code=x#fragment", state))
    }
}
