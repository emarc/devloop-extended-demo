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

import java.io.File;
import java.net.URL;
import java.net.URLClassLoader;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.function.Supplier;

/**
 * The share link: a public URL for the running app, for reviewers who give
 * feedback on it ({@code feedback.js}, {@link UiAnnotations#addFeedback}).
 * <p>
 * The tunnel is the Dev Tunnel add-on's ({@code org.parttio:dev-tunnel}, a
 * Cloudflare quick tunnel), which the app has as a dependency. The add-on
 * would open it from inside the app, where it dies with every restart and
 * comes back under a new address; here the daemon opens it through the
 * add-on's {@code PublicUrl} API instead, so the link lasts as long as the
 * daemon. The add-on's own "Remote" button is switched off in the app
 * ({@value #ADDON_PILL_PROPERTY}) to leave one way to share.
 * <p>
 * Someone who comes through the link gets the app and the feedback widget:
 * Flow gives its dev tools and Copilot to local addresses only, and the app
 * refuses a tunnelled request everything under {@code /devloop/} but posting
 * feedback.
 * <p>
 * Prototype extension, not part of upstream Flow.
 */
final class Share {

    /** Forwarded to the app: the add-on's own button, off. */
    static final String ADDON_PILL_PROPERTY = "dev.tunnel.enabled";

    /** Set by the app on what it forwards: the port it serves on. */
    static final String PORT_HEADER = "X-Devloop-App-Port";

    private static final Share INSTANCE = new Share();

    private Supplier<Optional<String>> classpath = Optional::empty;
    private String state = "off";
    private String url;
    private String message;
    private AutoCloseable tunnel;
    private int generation;
    private volatile int appPort;

    private Share() {
    }

    static Share get() {
        return INSTANCE;
    }

    /** Called once by the daemon, with where to find the app's classpath. */
    synchronized void configure(Supplier<Optional<String>> appClasspath) {
        classpath = appClasspath;
        if (System.getProperty(ADDON_PILL_PROPERTY) == null) {
            System.setProperty(ADDON_PILL_PROPERTY, "false");
        }
    }

    void appPort(String header) {
        try {
            if (header != null) {
                appPort = Integer.parseInt(header);
            }
        } catch (NumberFormatException e) {
            // Not from the app, then.
        }
    }

    /** {@code {state: off|starting|on|failed, url, message}}. */
    synchronized String json() {
        Map<String, Object> status = new LinkedHashMap<>();
        status.put("state", state);
        if (url != null) {
            status.put("url", url);
        }
        if (message != null) {
            status.put("message", message);
        }
        return MiniJson.write(status).replace("\n", " ");
    }

    synchronized String describe() {
        return switch (state) {
        case "on" -> "shared at " + url;
        case "starting" -> "opening a share link: " + message;
        case "failed" -> "no share link: " + message;
        default -> "not shared";
        };
    }

    /**
     * Opens the link, in the background: the first time downloads cloudflared
     * and every time waits for the address to resolve.
     *
     * @param port
     *            the app's port, or 0 for the one the app reported
     */
    synchronized void start(int port) {
        if (state.equals("on") || state.equals("starting")) {
            return;
        }
        int target = port > 0 ? port : appPort > 0 ? appPort : defaultPort();
        List<URL> jars = addonJars();
        if (jars == null) {
            fail("the app has no org.parttio:dev-tunnel dependency (or is "
                    + "not started yet)");
            return;
        }
        state = "starting";
        url = null;
        message = "port " + target
                + "; the first time downloads cloudflared (about 40 MB)";
        int mine = ++generation;
        Thread.ofPlatform().daemon().name("devloop-share").start(() -> {
            try {
                // The add-on needs Jackson, which the daemon doesn't have:
                // both come from the app's classpath, in their own loader.
                URLClassLoader loader = new URLClassLoader(
                        jars.toArray(URL[]::new),
                        ClassLoader.getPlatformClassLoader());
                Class<?> publicUrl = loader
                        .loadClass("org.vaadin.addons.devtunnel.PublicUrl");
                Object opened = publicUrl.getMethod("open", int.class)
                        .invoke(null, target);
                String address = (String) publicUrl.getMethod("url")
                        .invoke(opened);
                opened(mine, (AutoCloseable) opened, address);
            } catch (ReflectiveOperationException | RuntimeException
                    | LinkageError e) {
                Throwable cause = e.getCause() != null ? e.getCause() : e;
                synchronized (this) {
                    if (mine == generation) {
                        // The class says what a bare path or host doesn't.
                        fail(cause.getClass().getSimpleName()
                                + (cause.getMessage() == null ? ""
                                        : ": " + cause.getMessage()));
                    }
                }
            }
        });
    }

    private synchronized void opened(int mine, AutoCloseable opened,
            String address) {
        if (mine != generation) {
            // Stopped while it was opening.
            close(opened);
            return;
        }
        tunnel = opened;
        state = "on";
        url = address;
        message = null;
        Events.emit("share.started", "daemon", "The app is shared at "
                + address
                + ": reviewers can use it and leave feedback for the developer",
                List.of(), Map.of("url", address));
    }

    synchronized void stop() {
        generation++;
        boolean was = state.equals("on");
        if (tunnel != null) {
            close(tunnel);
            tunnel = null;
        }
        state = "off";
        url = null;
        message = null;
        if (was) {
            Events.emit("share.stopped", "daemon",
                    "The share link is closed");
        }
    }

    private void fail(String why) {
        state = "failed";
        url = null;
        message = why;
    }

    private static void close(AutoCloseable tunnel) {
        try {
            tunnel.close();
        } catch (Exception e) {
            System.err.println("share link not closed cleanly: " + e);
        }
    }

    /** The add-on and the Jackson it uses, from the app's classpath. */
    private List<URL> addonJars() {
        List<URL> jars = new ArrayList<>();
        boolean addon = false;
        for (String entry : classpath.get().orElse("")
                .split(File.pathSeparator)) {
            String name = Path.of(entry).getFileName() == null ? ""
                    : Path.of(entry).getFileName().toString();
            if (name.startsWith("dev-tunnel-") || name.startsWith("jackson-")) {
                try {
                    jars.add(Path.of(entry).toUri().toURL());
                    addon |= name.startsWith("dev-tunnel-");
                } catch (java.net.MalformedURLException e) {
                    // Skipped: it will be missed, and said so, at open.
                }
            }
        }
        return addon ? jars : null;
    }

    private static int defaultPort() {
        try {
            return Integer.parseInt(System.getenv().getOrDefault("PORT",
                    System.getProperty("server.port", "8080")));
        } catch (NumberFormatException e) {
            return 8080;
        }
    }
}
