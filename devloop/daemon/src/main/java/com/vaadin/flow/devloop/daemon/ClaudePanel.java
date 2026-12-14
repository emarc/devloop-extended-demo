/*
 * Copyright 2000-2026 Vaadin Ltd.
 *
 * Licensed under the Apache License, Version 2.0 (the "License"); you may not
 * use this file except in compliance with the License. You may obtain a copy of
 * the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS, WITHOUT
 * WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the
 * License for the specific language governing permissions and limitations under
 * the License.
 */
package com.vaadin.flow.devloop.daemon;

import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import com.sun.net.httpserver.HttpExchange;

/**
 * The browser side of the dev loop: serves the Annotations panel the app adds
 * to Copilot, and takes what the developer does in it.
 * <p>
 * The developer writes annotations there ({@link UiAnnotations}) and hands
 * them to Claude, one or all. A hand-over is a journal event that names
 * annotations by id and carries no text: a press can say which and when, never
 * what to do, so nothing a page posts here can steer Claude beyond the
 * annotations themselves. Claude's {@code vdx watch} on {@code developer.} -
 * or the next prompt's briefing - picks it up, and its review-dev-changes
 * skill says what each means.
 * <p>
 * Served under {@code /devloop/} on the Copilot bridge's loopback port:
 * <ul>
 * <li>{@code GET copilot-plugin.js} - the panel, which the app adds to its
 * page when it is given {@value #PLUGIN_PROPERTY};</li>
 * <li>{@code GET annotations} - {@code {items}}, all views;</li>
 * <li>{@code POST annotations} - adds one; {@code annotations/update},
 * {@code annotations/delete}, {@code annotations/reopen} and
 * {@code annotations/clear-done} change them;</li>
 * <li>{@code POST annotations/run} - {@code {ids}}: emits
 * {@code developer.run-annotations}, "fix these now";</li>
 * <li>{@code POST your-turn} - emits {@code developer.your-turn}, "review
 * what changed and fix every pending annotation";</li>
 * <li>{@code GET status} - {@code {pendingAnnotations}}, across all views;</li>
 * <li>{@code GET share}, {@code POST share} - {@code {on}}: the public link
 * for reviewers ({@link Share});</li>
 * <li>{@code GET feedback.js}, {@code POST feedback} - the reviewers' widget
 * and what they send: feedback the developer accepts
 * ({@code POST annotations/accept}) or deletes. The app lets a request that
 * came through the link reach these two and nothing else.</li>
 * </ul>
 * Only pages from a loopback origin may call it, so another site can't hand
 * over on the developer's behalf. In practice the caller is the app, which
 * forwards its own pages' requests (the browser may not reach this port).
 * <p>
 * Prototype extension, not part of upstream Flow.
 */
final class ClaudePanel {

    /** Forwarded to the app, like every {@code vaadin.*} property. */
    static final String PLUGIN_PROPERTY = "vaadin.devloop.copilotPlugin";

    private static final int MAX_BODY = 256 * 1024;

    /** The scripts' source in a checkout, read live so an edit needs no rebuild. */
    private static final String SCRIPT_SOURCES = "devloop/daemon/src/main/resources/devloop";

    private final Path root;
    private final Annotations copilotComments;
    private final UiAnnotations annotations;

    ClaudePanel(Path root) {
        this.root = root;
        this.copilotComments = new Annotations(
                root.resolve("vaadin-copilot-comments.json"));
        this.annotations = UiAnnotations.at(root);
    }

    void handle(HttpExchange exchange) throws IOException {
        try (exchange) {
            String origin = exchange.getRequestHeaders().getFirst("Origin");
            if (origin != null && !isLoopback(origin)) {
                send(exchange, 403, "text/plain", "origin not allowed");
                return;
            }
            if (origin != null) {
                exchange.getResponseHeaders()
                        .add("Access-Control-Allow-Origin", origin);
                exchange.getResponseHeaders().add("Vary", "Origin");
            }
            String path = exchange.getRequestURI().getPath()
                    .substring("/devloop/".length());
            // The app says where it listens; a share link needs to know.
            Share.get().appPort(
                    exchange.getRequestHeaders().getFirst(Share.PORT_HEADER));
            String method = exchange.getRequestMethod();
            if (method.equals("OPTIONS")) {
                exchange.getResponseHeaders().add(
                        "Access-Control-Allow-Methods", "GET, POST");
                exchange.getResponseHeaders()
                        .add("Access-Control-Allow-Headers", "Content-Type");
                exchange.sendResponseHeaders(204, -1);
                return;
            }
            try {
                route(exchange, method + " " + path);
            } catch (RuntimeException e) {
                send(exchange, 400, "text/plain", String.valueOf(e.getMessage()));
            }
        }
    }

    private void route(HttpExchange exchange, String request)
            throws IOException {
        switch (request) {
        case "GET copilot-plugin.js", "GET point.js", "GET feedback.js" -> script(
                exchange, request.substring("GET ".length()));
        case "POST feedback" -> {
            // From a reviewer, through the share link: stored for the
            // developer to look at. Nothing of it is echoed or run.
            if (annotations.addFeedback(body(exchange))) {
                send(exchange, 200, "application/json", "{}");
            } else {
                send(exchange, 429, "text/plain", "too much feedback waiting");
            }
        }
        case "POST annotations/accept" -> {
            List<Long> ids = null;
            if (body(exchange).get("ids") instanceof List<?> list) {
                ids = new ArrayList<>();
                for (Object o : list) {
                    ids.add(((Number) o).longValue());
                }
            }
            annotations.accept(ids);
            reply(exchange, true);
        }
        case "GET share" -> send(exchange, 200, "application/json",
                Share.get().json());
        case "POST share" -> {
            if (Boolean.TRUE.equals(body(exchange).get("on"))) {
                Share.get().start(0);
            } else {
                Share.get().stop();
            }
            send(exchange, 200, "application/json", Share.get().json());
        }
        case "GET status" -> send(exchange, 200, "application/json",
                "{\"pendingAnnotations\":" + (annotations.open()
                        + copilotComments.pending().size()) + "}");
        case "GET annotations" -> send(exchange, 200, "application/json",
                annotations.json());
        case "POST annotations" -> {
            Map<String, Object> body = body(exchange);
            Map<String, Object> item = annotations.add(body);
            if (Boolean.TRUE.equals(body.get("run"))) {
                run(List.of(((Number) item.get("id")).longValue()));
            }
            send(exchange, 200, "application/json", MiniJson.write(item));
        }
        case "POST annotations/update" -> {
            Map<String, Object> body = body(exchange);
            reply(exchange, annotations.update(id(body), body));
        }
        case "POST annotations/delete" -> reply(exchange,
                annotations.delete(id(body(exchange))));
        case "POST annotations/reopen" -> reply(exchange,
                annotations.status(id(body(exchange)), "pending", null));
        case "POST annotations/clear-done" -> {
            body(exchange);
            annotations.clearClosed();
            reply(exchange, true);
        }
        case "POST annotations/run" -> {
            List<Long> ids = new ArrayList<>();
            if (body(exchange).get("ids") instanceof List<?> list) {
                list.forEach(o -> ids.add(((Number) o).longValue()));
            }
            run(ids);
            reply(exchange, true);
        }
        case "POST your-turn" -> {
            body(exchange);
            List<Long> sent = annotations.send(null);
            Events.emit("developer.your-turn", "developer",
                    "Your turn: the developer handed over to Claude"
                            + (sent.isEmpty() ? ""
                                    : ", with annotations " + ids(sent)),
                    List.of(), Map.of("ids", ids(sent)));
            reply(exchange, true);
        }
        default -> send(exchange, 404, "text/plain", "not found");
        }
    }

    private void run(List<Long> ids) {
        List<Long> sent = annotations.send(ids);
        if (!sent.isEmpty()) {
            Events.emit("developer.run-annotations", "developer",
                    "Run annotations " + ids(sent)
                            + ": the developer asks Claude to fix these now",
                    List.of(), Map.of("ids", ids(sent)));
        }
    }

    private static String ids(List<Long> ids) {
        return String.join(",", ids.stream().map(String::valueOf).toList());
    }

    private static long id(Map<String, Object> body) {
        return body.get("id") instanceof Number n ? n.longValue() : -1;
    }

    private static Map<String, Object> body(HttpExchange exchange)
            throws IOException {
        byte[] bytes = exchange.getRequestBody().readNBytes(MAX_BODY + 1);
        if (bytes.length > MAX_BODY) {
            throw new IllegalArgumentException("request too large");
        }
        String json = new String(bytes, StandardCharsets.UTF_8);
        return json.isBlank() ? Map.of() : MiniJson.object(json);
    }

    private static void reply(HttpExchange exchange, boolean found)
            throws IOException {
        if (found) {
            send(exchange, 200, "application/json", "{}");
        } else {
            send(exchange, 404, "text/plain", "no such annotation");
        }
    }

    private void script(HttpExchange exchange, String name)
            throws IOException {
        exchange.getResponseHeaders().add("Cache-Control", "no-store");
        Path source = root.resolve(SCRIPT_SOURCES).resolve(name);
        if (Files.isRegularFile(source)) {
            send(exchange, 200, "text/javascript",
                    Files.readString(source, StandardCharsets.UTF_8));
            return;
        }
        try (InputStream in = ClaudePanel.class
                .getResourceAsStream("/devloop/" + name)) {
            if (in == null) {
                send(exchange, 404, "text/plain", name + " not in the jar");
                return;
            }
            send(exchange, 200, "text/javascript",
                    new String(in.readAllBytes(), StandardCharsets.UTF_8));
        }
    }

    private static boolean isLoopback(String origin) {
        try {
            String host = URI.create(origin).getHost();
            return host != null && (host.equals("localhost")
                    || host.equals("127.0.0.1") || host.equals("[::1]"));
        } catch (IllegalArgumentException e) {
            return false;
        }
    }

    private static void send(HttpExchange exchange, int status,
            String contentType, String body) throws IOException {
        byte[] out = body.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().add("Content-Type",
                contentType + "; charset=utf-8");
        exchange.sendResponseHeaders(status, out.length == 0 ? -1 : out.length);
        if (out.length > 0) {
            exchange.getResponseBody().write(out);
        }
    }
}
