package inc.fun.joyride.skydive;

import inc.fun.joyride.ChatCredentials;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.function.LongSupplier;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;


/** A single fresh, typed session. Neither the peer nor a tool can supply a URL,
 * headers, model, credentials or a session to resume. */
final class SkydiveSignaling implements AutoCloseable {
    record Answer(String id, String sdp, String type) {}
    enum Platform {
        ANDROID("android"), MACOS_EVALUATION("macos");
        final String wire;
        Platform(String wire) { this.wire = wire; }
    }
    // TODO: Switch to ANDROID before release, once Android offers are supported.
    private static final Platform PROTOTYPE_PLATFORM = Platform.MACOS_EVALUATION;
    interface Login { ChatCredentials current(int remainingMs) throws Exception; }

    static void authorize(HttpsURLConnection request, ChatCredentials credentials) throws IOException {
        if (credentials.getToken().isBlank()) throw new IOException("Sign-in required");
        request.setRequestProperty("Authorization", "Bearer " + credentials.getToken());
        if (credentials.getAccountId() != null)
            request.setRequestProperty("ChatGPT-Account-Id", credentials.getAccountId());
    }
    static final class Status extends IOException {
        final int code;
        final String category;
        Status(int code, InputStream detail) {
            this.code = code;
            this.category = category(code, detail);
        }

        boolean accessDenied() {
            return code == 403 || (code == 400 && "entitlement".equals(category));
        }

        boolean usageLimited() {
            return "usage_limit".equals(category);
        }

        private static boolean isUsageLimit(Object id) {
            return "rate_limit_exceeded".equals(id) || "usage_limit_reached".equals(id);
        }

        private static boolean hasUsageLimit(String body) {
            try {
                JSONObject response = new JSONObject(body);
                JSONObject error = response.has("error") ? response.optJSONObject("error") : response;
                return error != null && (isUsageLimit(error.opt("code")) || isUsageLimit(error.opt("type")));
            } catch (JSONException ignored) {
                return false;
            }
        }

        // Emit only local constants. A validation message can echo any
        // part of the request. Never forward it to RPC, logs or traces.
        private static String category(int code, InputStream detail) {
            if (code == 401 || code == 403) return "access";
            if (code != 400 && code != 429) return "";
            if (detail == null) return code == 400 ? "empty" : "";
            try (detail) {
                byte[] bytes = detail.readNBytes(8192);
                String body = new String(bytes, StandardCharsets.UTF_8);
                if (hasUsageLimit(body)) return "usage_limit";
                if (code == 429) return "";
                String message = body.toLowerCase(java.util.Locale.ROOT);
                if (message.isBlank()) return "empty";
                if (message.contains("<html")) return "html";
                if (message.contains("platform") || message.contains("macos") || message.contains("android")) return "platform";
                String words = message.replace('_', ' ').replace('-', ' ');
                if (words.contains("entitlement") || words.contains("access denied")
                        || words.contains("no access") || words.contains("not have access")
                        || words.contains("n’t have access") || words.contains("n't have access")
                        || words.contains("skydive access required") || words.contains("forbidden")
                        || words.contains("not entitled") || words.contains("permission denied")
                        || words.contains("skydive not enabled") || words.contains("skydive is not enabled"))
                    return "entitlement";
                if (message.contains("permission") || message.contains("access") || message.contains("unauthorized")
                        || message.contains("not allowed") || message.contains("unsupported client")
                        || message.contains("entitlement") || message.contains("forbidden")
                        || message.contains("not enabled") || message.contains("authorization")) return "access";
                if (message.contains("sdp") || message.contains("webrtc")) return "transport";
                for (String field : java.util.List.of("keyboard", "command_extensions", "timing", "reasoning_effort",
                        "drawing", "previews", "model", "audio", "video", "transport", "computer", "input", "session"))
                    if (message.contains(field)) return field;
                if (message.contains("missing") || message.contains("required") || message.contains("validation"))
                    return "schema";
                return message.stripLeading().startsWith("{") ? "json" : "other";
            } catch (IOException ignored) { return "unreadable"; }
        }
    }

    private final Login login;
    private final LongSupplier clock;
    private final int budget;
    private final java.util.concurrent.Executor cleanup;
    private volatile boolean closed;
    private volatile HttpsURLConnection pending;

    SkydiveSignaling(Login login, LongSupplier clock, int budget, java.util.concurrent.Executor cleanup) {
        this.cleanup = cleanup;
        this.login = login;
        this.clock = clock;
        this.budget = budget;
    }

    static JSONObject offer(String sdp) throws Exception {
        return offer(sdp, PROTOTYPE_PLATFORM);
    }

    static JSONObject offer(String sdp, Platform platform) throws Exception {
        return offer(sdp, platform, false);
    }

    static JSONObject offer(String sdp, Platform platform, boolean ink) throws Exception {
        // The foreground overlay renders annotations in both input modes.
        var drawing = new JSONArray();
        if (ink) {
            drawing.put("ink");
            drawing.put("annotations.clear");
        }
        JSONObject computer = new JSONObject().put("platform", platform.wire)
            .put("reasoning_effort", "low").put("command_extensions", new JSONArray().put("hangup"))
            .put("timing", new JSONObject().put("sleep_mode", "relative")
                .put("client_monotonic", true).put("client_action_freshness", true))
            .put("keyboard", new JSONObject().put("keys", new JSONArray())
                .put("symbolic_hotkeys", new JSONArray()))
            .put("drawing", new JSONObject().put("supported", drawing))
            .put("previews", new JSONArray());
        return new JSONObject()
            .put("session", new JSONObject().put("type", "skydive").put("computer", computer).put("input", new JSONArray()))
            .put("transport", new JSONObject().put("type", "webrtc").put("dcid", 0).put("sdp", sdp));
    }

    static Answer parse(JSONObject body) throws Exception {
        JSONObject session = body.getJSONObject("session"), transport = body.getJSONObject("transport");
        if (!"webrtc".equals(transport.opt("type")) || (transport.has("dcid") && !Integer.valueOf(0).equals(transport.opt("dcid")))
                || !(session.opt("id") instanceof String id) || id.isBlank() || id.length() > 256
                || !(transport.opt("sdp") instanceof String sdp) || !sdp.startsWith("v=0"))
            throw new IOException("Invalid Skydive answer");
        // The service's session identifier is needed only by the peer.
        return new Answer(id, sdp, "skydive");
    }

    private int remaining(long deadline) throws IOException {
        long ms = deadline - clock.getAsLong();
        if (closed || ms <= 0) throw new IOException("Skydive ended");
        return (int) ms;
    }

    public Answer answer(String sdp, boolean ink) throws Exception {
        long deadline = clock.getAsLong() + budget;
        byte[] body = offer(sdp, PROTOTYPE_PLATFORM, ink).toString().getBytes(StandardCharsets.UTF_8);
        ChatCredentials credential = login.current(remaining(deadline));
        HttpsURLConnection request = (HttpsURLConnection) new URL("https://chatgpt.com/realtime/sd").openConnection();
        pending = request;
        try {
            request.setInstanceFollowRedirects(false);
            request.setUseCaches(false);
            request.setConnectTimeout(remaining(deadline));
            request.setReadTimeout(remaining(deadline));
            request.setRequestMethod("POST");
            request.setDoOutput(true);
            request.setFixedLengthStreamingMode(body.length);
            request.setRequestProperty("User-Agent", "Joyride-Android/1");
            request.setRequestProperty("Content-Type", "application/json");
            authorize(request, credential);
            remaining(deadline);
            try (var out = request.getOutputStream()) {
                remaining(deadline);
                out.write(body);
            }
            request.setReadTimeout(remaining(deadline));
            int status = request.getResponseCode();
            if (status / 100 != 2) throw new Status(status, status == 400 || status == 429 ? request.getErrorStream() : null);
            try (var in = request.getInputStream()) {
                ByteArrayOutputStream bytes = new ByteArrayOutputStream();
                byte[] chunk = new byte[4096];
                while (true) {
                    request.setReadTimeout(remaining(deadline));
                    int n = in.read(chunk);
                    if (n < 0) break;
                    if (bytes.size() + n > 131072) throw new IOException("Oversized Skydive answer");
                    bytes.write(chunk, 0, n);
                }
                return parse(new JSONObject(bytes.toString("UTF-8")));
            }
        } finally {
            pending = null;
            request.disconnect();
        }
    }

    @Override public void close() {
        closed = true;
        HttpsURLConnection request = pending;
        if (request != null) {
            // Revocation is synchronous. Disconnect can block, including
            // when the caller is the assistant-off observer on the UI thread.
            try { cleanup.execute(request::disconnect); }
            catch (java.util.concurrent.RejectedExecutionException busy) {
                // The exchange is bounded and always disconnects in finally.
            }
        }
    }
}
