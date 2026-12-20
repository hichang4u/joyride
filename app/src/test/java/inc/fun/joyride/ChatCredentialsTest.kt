package inc.`fun`.joyride.skydive

import inc.`fun`.joyride.ChatCredentials
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.net.URL
import java.util.Base64
import javax.net.ssl.HttpsURLConnection

class ChatCredentialsTest {
    @Test fun signOutRejectsLateRefreshButAllowsNewLogin() {
        val sessions = inc.`fun`.joyride.SessionRevision()
        val refresh = sessions.current()
        var saved = "old"
        sessions.change { saved = "" }
        assertThrows(IllegalStateException::class.java) { sessions.change(refresh) { saved = "old" } }
        assertEquals("", saved)
        sessions.change { saved = "new" }
        assertThrows(IllegalStateException::class.java) { sessions.change(refresh) { saved = "old" } }
        assertEquals("new", saved)
    }

    private fun jwt(account: Any, plan: String = "business"): String {
        val auth = JSONObject().put("chatgpt_account_id", account).put("chatgpt_plan_type", plan)
        val claims = JSONObject().put("https://api.openai.com/auth", auth).toString()
        return "header." + Base64.getUrlEncoder().withoutPadding().encodeToString(claims.toByteArray()) + ".sig"
    }

    private fun tokens(access: String, id: String? = null) =
        JSONObject().put("access_token", access).put("id_token", id)

    private fun headers(credentials: ChatCredentials): Map<String, String> {
        val headers = mutableMapOf<String, String>()
        val request = object : HttpsURLConnection(URL("https://example.invalid")) {
            override fun setRequestProperty(key: String, value: String) { headers[key] = value }
            override fun connect(): Unit = error("No network in this test")
            override fun disconnect() = Unit
            override fun usingProxy() = false
            override fun getCipherSuite() = error("No TLS")
            override fun getLocalCertificates() = null
            override fun getServerCertificates() = error("No TLS")
        }
        SkydiveSignaling.authorize(request, credentials)
        return headers
    }

    @Test fun legacySessionsSendTheActiveAccountRegardlessOfPlan() {
        for (plan in listOf("team", "business", "pro", "plus", "unknown")) {
            val token = jwt("acct-123", plan)
            assertEquals(mapOf("Authorization" to "Bearer $token", "ChatGPT-Account-Id" to "acct-123"),
                headers(ChatCredentials.stored(tokens(token))))
        }
    }

    @Test fun idTokenWorkspaceSurvivesStorageAndRefreshButNotAnotherLogin() {
        val initial = ChatCredentials.exchanged(tokens("opaque", jwt("company")))
        val stored = ChatCredentials.stored(tokens("opaque").put("account_id", initial.accountId))
        val renewed = ChatCredentials.exchanged(tokens("new"), stored)
        assertEquals(mapOf("Authorization" to "Bearer new", "ChatGPT-Account-Id" to "company"),
            headers(renewed))
        val personal = ChatCredentials.exchanged(tokens(jwt("personal", "pro")), renewed)
        assertEquals("personal", personal.accountId)
        assertEquals(mapOf("Authorization" to "Bearer other"), headers(ChatCredentials.exchanged(tokens("other"))))
    }

    @Test fun bearerWorkspaceTakesPrecedenceOverOtherHints() {
        val selected = ChatCredentials.exchanged(tokens(jwt("active"), jwt("other")))
        assertEquals("active", selected.accountId)
    }

    @Test fun absentMalformedOrUnsafeHintsUseOnlyTheBearer() {
        for (id in listOf("opaque", "a.!@#.b", "a.e30.b", jwt(""), jwt("office\r\nX-Test: bad"),
            jwt(42), jwt("a".repeat(129)))) {
            assertEquals(mapOf("Authorization" to "Bearer token"),
                headers(ChatCredentials.exchanged(tokens("token", id))))
        }
        assertThrows(java.io.IOException::class.java) {
            headers(ChatCredentials.exchanged(tokens(" ")))
        }
    }
}
