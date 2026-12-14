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
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * The dev loop's own UI annotations: the developer's notes on the running UI,
 * written in the Annotations panel the daemon adds to Copilot
 * ({@code copilot-plugin.js}) and read by Claude as plain text
 * ({@code vdx annotations}).
 * <p>
 * An annotation is a text with what it is about: any number of components, a
 * point (a spot in a layout, described by the layout it is in, its place among
 * the layout's children and pixel distances to them) or nothing at all. Every
 * component comes with the Java source line that created it - the app adds
 * that on the way in, see {@code DevLoopCopilotPlugin} - and the text of that
 * line, so a line that has moved since can be found again. That is what lets
 * Claude act on an annotation without opening a browser.
 * <p>
 * States: {@code pending} (collected), {@code sent} (the developer pressed
 * Run), {@code working} (Claude picked it up), {@code done} and
 * {@code skipped} (Claude's verdict, with a one-line result). Before all of
 * those, {@code feedback}: a note from a reviewer who used the app through the
 * share link ({@link Share}). It is the developer's to accept (then it is
 * pending) or dismiss; until then Claude is not shown it.
 * <p>
 * Kept in {@value #FILE} under the application, as
 * {@code {next, items:[{id, text, status, result, view, targets, point, ...}]}}.
 * Separate from Copilot's own {@code vaadin-copilot-comments.json}, which
 * {@link Annotations} follows.
 * <p>
 * Prototype extension, not part of upstream Flow.
 */
final class UiAnnotations {

    static final String FILE = ".vaadin/annotations.json";

    private static final String FEEDBACK = "feedback";

    private static final List<String> FROM_BROWSER = List.of("text", "view",
            "viewTitle", "viewClass", "targets", "point", "browser");
    private static final Map<Path, UiAnnotations> STORES = new ConcurrentHashMap<>();

    private final Path root;
    private final Path file;

    private UiAnnotations(Path root) {
        this.root = root;
        this.file = root.resolve(FILE);
    }

    /** The one store of an application: the panel and the CLI share it. */
    static UiAnnotations at(Path root) {
        return STORES.computeIfAbsent(root.toAbsolutePath().normalize(),
                UiAnnotations::new);
    }

    /** Everything, as the panel reads it: {@code {"items":[...]}}. */
    synchronized String json() {
        return MiniJson.write(Map.of("items", items(load())));
    }

    /** Annotations the developer still waits for. */
    synchronized int open() {
        return (int) items(load()).stream().filter(UiAnnotations::isOpen)
                .count();
    }

    synchronized Map<String, Object> add(Map<String, Object> from) {
        Map<String, Object> store = load();
        long id = store.get("next") instanceof Number n ? n.longValue() : 1;
        store.put("next", id + 1);
        Map<String, Object> item = new LinkedHashMap<>();
        item.put("id", id);
        item.put("status", "pending");
        item.put("createdAt", Instant.now().toString());
        copy(from, item);
        items(store).add(item);
        save(store);
        Events.emit("annotation.added", "developer",
                "#" + id + " \"" + clip(text(item), 120) + "\" on "
                        + item.getOrDefault("view", "?"),
                List.of(FILE), Map.of("id", String.valueOf(id)));
        return item;
    }

    /** How much unaccepted feedback is kept; more is refused. */
    private static final int MAX_FEEDBACK = 200;

    /**
     * A reviewer's note, from the share link. Not an annotation yet: the
     * journal gets its id and who sent it, never its text.
     *
     * @return false when there is too much unaccepted feedback already
     */
    synchronized boolean addFeedback(Map<String, Object> from) {
        Map<String, Object> store = load();
        if (items(store).stream().filter(UiAnnotations::isFeedback)
                .count() >= MAX_FEEDBACK) {
            return false;
        }
        long id = store.get("next") instanceof Number n ? n.longValue() : 1;
        store.put("next", id + 1);
        Map<String, Object> item = new LinkedHashMap<>();
        item.put("id", id);
        item.put("status", FEEDBACK);
        item.put("createdAt", Instant.now().toString());
        String name = clip(String.valueOf(from.getOrDefault("from", ""))
                .replaceAll("\\p{Cntrl}", " ").strip(), 60);
        item.put("from", name.isEmpty() ? "a reviewer" : name);
        copy(from, item);
        items(store).add(item);
        save(store);
        Events.emit("feedback.added", "reviewer",
                "#" + id + " feedback through the share link on "
                        + clip(String.valueOf(item.getOrDefault("view", "?")),
                                80)
                        + ", waiting for the developer to accept or dismiss it",
                List.of(FILE), Map.of("id", String.valueOf(id)));
        return true;
    }

    /**
     * The developer accepts feedback - the given notes, or all for
     * {@code null} - which makes them pending annotations.
     */
    synchronized List<Long> accept(Collection<Long> ids) {
        Map<String, Object> store = load();
        List<Long> accepted = new ArrayList<>();
        for (Map<String, Object> item : items(store)) {
            if (isFeedback(item) && (ids == null || ids.contains(id(item)))) {
                item.put("status", "pending");
                accepted.add(id(item));
            }
        }
        if (!accepted.isEmpty()) {
            save(store);
        }
        return accepted;
    }

    /** Replaces text and targets; an edited annotation is pending again. */
    synchronized boolean update(long id, Map<String, Object> from) {
        Map<String, Object> store = load();
        Map<String, Object> item = find(store, id);
        if (item == null) {
            return false;
        }
        item.remove("point");
        copy(from, item);
        item.put("status", "pending");
        item.remove("result");
        item.put("updatedAt", Instant.now().toString());
        save(store);
        return true;
    }

    synchronized boolean delete(long id) {
        Map<String, Object> store = load();
        boolean removed = items(store).removeIf(item -> id(item) == id);
        if (removed) {
            save(store);
        }
        return removed;
    }

    /** Removes what Claude has closed; returns how many. */
    synchronized int clearClosed() {
        Map<String, Object> store = load();
        int before = items(store).size();
        items(store).removeIf(
                item -> !isOpen(item) && !isFeedback(item));
        save(store);
        return before - items(store).size();
    }

    /**
     * Marks annotations as sent to Claude: the given ones, or every pending
     * one for {@code null}. Returns the ids that were pending.
     */
    synchronized List<Long> send(Collection<Long> ids) {
        Map<String, Object> store = load();
        List<Long> sent = new ArrayList<>();
        for (Map<String, Object> item : items(store)) {
            if ("pending".equals(item.get("status"))
                    && (ids == null || ids.contains(id(item)))) {
                item.put("status", "sent");
                sent.add(id(item));
            }
        }
        if (!sent.isEmpty()) {
            save(store);
        }
        return sent;
    }

    synchronized boolean status(long id, String status, String result) {
        Map<String, Object> store = load();
        Map<String, Object> item = find(store, id);
        if (item == null) {
            return false;
        }
        item.put("status", status);
        if (result == null || result.isBlank()) {
            item.remove("result");
        } else {
            item.put("result", result.strip());
        }
        item.put("updatedAt", Instant.now().toString());
        save(store);
        return true;
    }

    /**
     * What Claude reads: the given annotations, or for {@code null} the open
     * ones ({@code closed} adds done and skipped), as text.
     */
    synchronized List<String> describe(Collection<Long> ids, boolean closed) {
        List<Map<String, Object>> all = items(load());
        List<String> lines = new ArrayList<>();
        int hidden = 0;
        int feedback = 0;
        for (Map<String, Object> item : all) {
            if (isFeedback(item)) {
                // Not the developer's word yet, so not Claude's to read.
                feedback++;
                continue;
            }
            if (ids != null ? !ids.contains(id(item))
                    : !closed && !isOpen(item)) {
                hidden += ids == null ? 1 : 0;
                continue;
            }
            if (!lines.isEmpty()) {
                lines.add("");
            }
            describe(item, lines);
        }
        if (lines.isEmpty()) {
            lines.add(ids != null ? "no such annotation"
                    : "no open annotations");
        }
        if (hidden > 0) {
            lines.add("");
            lines.add("(" + hidden + " done or skipped: --all shows them)");
        }
        if (feedback > 0) {
            lines.add("");
            lines.add("(" + feedback + " from reviewers, not shown: the "
                    + "developer has not accepted them)");
        }
        return lines;
    }

    @SuppressWarnings("unchecked")
    private void describe(Map<String, Object> item, List<String> lines) {
        String view = String.valueOf(item.getOrDefault("view", "?"));
        Object viewClass = item.get("viewClass");
        Path viewSource = viewClass == null ? null
                : sourceFile(viewClass.toString(), null);
        // The view's file is named once, in full; lines in it go by file name.
        String viewPath = viewSource == null ? null : rel(viewSource);
        lines.add("#" + id(item) + "  " + item.get("status") + "  view "
                + view
                + (viewClass == null ? ""
                        : "  " + simpleName(viewClass.toString()))
                + (viewPath == null ? "" : " (" + viewPath + ")"));
        text(item).strip().lines().forEach(l -> lines.add("  \"" + l + "\""));
        if (item.get("from") != null) {
            lines.add("  from " + ("a reviewer".equals(item.get("from"))
                    ? "a reviewer"
                    : "a reviewer (" + item.get("from") + ")")
                    + ", accepted by the developer");
        }
        if (item.get("result") != null) {
            lines.add("  result: " + item.get("result"));
        }
        List<Map<String, Object>> targets = maps(item.get("targets"));
        if (!targets.isEmpty()) {
            lines.add("  components");
            table(targets, "    ", viewPath, lines);
        }
        if (item.get("point") instanceof Map<?, ?> p) {
            Map<String, Object> point = (Map<String, Object>) p;
            lines.add("  point");
            if (point.get("lines") instanceof List<?> text) {
                text.forEach(l -> lines.add("    " + l));
            }
            List<Map<String, Object>> refs = maps(point.get("refs"));
            if (!refs.isEmpty()) {
                lines.add("    where those are");
                table(refs, "      ", viewPath, lines);
            }
        }
        if (targets.isEmpty() && item.get("point") == null) {
            lines.add("  general: no component");
        }
        if (item.get("browser") instanceof Map<?, ?> b) {
            lines.add("  browser " + number(b.get("w")) + " x "
                    + number(b.get("h")));
        }
    }

    private void table(List<Map<String, Object>> targets, String indent,
            String viewPath, List<String> lines) {
        int width = targets.stream()
                .mapToInt(t -> String.valueOf(t.get("name")).length()).max()
                .orElse(0);
        for (Map<String, Object> t : targets) {
            StringBuilder sb = new StringBuilder(indent);
            sb.append(String.format("%-" + width + "s", t.get("name")));
            if (t.get("w") != null) {
                sb.append("  ").append(String.format("%-10s",
                        number(t.get("w")) + " x " + number(t.get("h"))));
            }
            sb.append("  ").append(location(t.get("source"), viewPath));
            lines.add(sb.toString());
            if (t.get("attach") instanceof Map<?, ?> attach
                    && !attach.equals(t.get("source"))) {
                lines.add(indent + " ".repeat(width) + "  added to its parent at "
                        + location(attach, viewPath));
            }
        }
    }

    /**
     * {@code path:line} of a source location, with the line's code. The
     * recorded line number is only as good as the file was then, so the
     * recorded code decides: found elsewhere, the line has moved; not found,
     * the reader is told what used to be there.
     */
    private String location(Object source, String viewPath) {
        if (!(source instanceof Map<?, ?> s) || s.get("path") == null) {
            return source instanceof Map<?, ?> m && m.get("className") != null
                    ? m.get("className") + ":" + number(m.get("line"))
                            + " (not in this project's sources)"
                    : "(no source location)";
        }
        String file = s.get("path").toString();
        String path = file.equals(viewPath)
                ? file.substring(file.lastIndexOf('/') + 1)
                : file;
        long line = s.get("line") instanceof Number n ? n.longValue() : 0;
        String code = s.get("code") == null ? null : s.get("code").toString();
        List<String> now;
        try {
            now = Files.readAllLines(root.resolve(file));
        } catch (IOException | RuntimeException e) {
            return path + ":" + line + " (file is gone)";
        }
        if (code == null || line >= 1 && line <= now.size()
                && now.get((int) line - 1).strip().equals(code)) {
            return path + ":" + line + (code == null ? "" : "  " + code);
        }
        int found = -1;
        for (int i = 0; i < now.size(); i++) {
            if (now.get(i).strip().equals(code)) {
                if (found >= 0) {
                    found = -2;
                    break;
                }
                found = i;
            }
        }
        return found >= 0
                ? path + ":" + (found + 1) + "  " + code + "  (was line "
                        + line + ")"
                : path + ":" + line + " (changed since; it was: " + code + ")";
    }

    /** Fills in {@code path} and {@code code} where a source location is. */
    @SuppressWarnings("unchecked")
    private void resolveSources(Map<String, Object> item) {
        List<Map<String, Object>> all = new ArrayList<>(
                maps(item.get("targets")));
        if (item.get("point") instanceof Map<?, ?> point) {
            all.addAll(maps(((Map<String, Object>) point).get("refs")));
        }
        for (Map<String, Object> target : all) {
            for (String key : List.of("source", "attach")) {
                if (!(target.get(key) instanceof Map<?, ?> m)) {
                    continue;
                }
                Map<String, Object> source = (Map<String, Object>) m;
                Path path = sourceFile(String.valueOf(source.get("className")),
                        source.get("file") == null ? null
                                : source.get("file").toString());
                if (path == null) {
                    continue;
                }
                source.put("path", rel(path));
                if (source.get("line") instanceof Number n) {
                    try {
                        List<String> lines = Files.readAllLines(path);
                        if (n.intValue() >= 1 && n.intValue() <= lines.size()) {
                            source.put("code", clip(
                                    lines.get(n.intValue() - 1).strip(), 160));
                        }
                    } catch (IOException | RuntimeException e) {
                        // No code then: the line number stands on its own.
                    }
                }
            }
        }
    }

    private Path sourceFile(String className, String fileName) {
        int dollar = className.indexOf('$');
        String outer = dollar < 0 ? className : className.substring(0, dollar);
        int dot = outer.lastIndexOf('.');
        String dir = dot < 0 ? "" : outer.substring(0, dot).replace('.', '/');
        String name = fileName != null ? fileName
                : outer.substring(dot + 1) + ".java";
        for (String sources : List.of("src/main/java", "src/main/kotlin",
                "src/test/java")) {
            Path candidate = root.resolve(sources).resolve(dir).resolve(name);
            if (Files.isRegularFile(candidate)) {
                return candidate;
            }
        }
        return null;
    }

    private String rel(Path path) {
        return root.relativize(path).toString().replace('\\', '/');
    }

    private void copy(Map<String, Object> from, Map<String, Object> item) {
        for (String key : FROM_BROWSER) {
            if (from.get(key) != null) {
                item.put(key, from.get(key));
            }
        }
        item.put("text", clip(text(item), 4000));
        resolveSources(item);
    }

    private Map<String, Object> load() {
        if (Files.isRegularFile(file)) {
            try {
                Map<String, Object> store = MiniJson
                        .object(Files.readString(file, StandardCharsets.UTF_8));
                if (store.get("items") instanceof List<?>) {
                    return store;
                }
            } catch (IOException | RuntimeException e) {
                System.err.println("annotations unreadable, starting empty: "
                        + file + ": " + e);
            }
        }
        Map<String, Object> store = new LinkedHashMap<>();
        store.put("next", 1L);
        store.put("items", new ArrayList<>());
        return store;
    }

    private void save(Map<String, Object> store) {
        try {
            Files.createDirectories(file.getParent());
            Path tmp = file.resolveSibling(file.getFileName() + ".tmp");
            Files.writeString(tmp, MiniJson.write(store) + "\n",
                    StandardCharsets.UTF_8);
            Files.move(tmp, file, StandardCopyOption.REPLACE_EXISTING);
        } catch (IOException e) {
            System.err.println("annotations not saved: " + file + ": " + e);
        }
    }

    private static Map<String, Object> find(Map<String, Object> store,
            long id) {
        return items(store).stream().filter(item -> id(item) == id).findFirst()
                .orElse(null);
    }

    @SuppressWarnings("unchecked")
    private static List<Map<String, Object>> items(Map<String, Object> store) {
        return (List<Map<String, Object>>) store.get("items");
    }

    @SuppressWarnings("unchecked")
    private static List<Map<String, Object>> maps(Object list) {
        List<Map<String, Object>> maps = new ArrayList<>();
        if (list instanceof List<?> l) {
            for (Object o : l) {
                if (o instanceof Map<?, ?> m) {
                    maps.add((Map<String, Object>) m);
                }
            }
        }
        return maps;
    }

    private static boolean isOpen(Map<String, Object> item) {
        return List.of("pending", "sent", "working")
                .contains(item.get("status"));
    }

    private static boolean isFeedback(Map<String, Object> item) {
        return FEEDBACK.equals(item.get("status"));
    }

    private static long id(Map<String, Object> item) {
        return item.get("id") instanceof Number n ? n.longValue() : -1;
    }

    private static String text(Map<String, Object> item) {
        return String.valueOf(item.getOrDefault("text", ""));
    }

    private static String number(Object n) {
        return n instanceof Number num ? String.valueOf(Math.round(
                num.doubleValue())) : "?";
    }

    private static String simpleName(String className) {
        return className.substring(className.lastIndexOf('.') + 1);
    }

    private static String clip(String s, int max) {
        return s.length() > max ? s.substring(0, max) + "…" : s;
    }
}
